import { and, eq, exists, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { user } from "../databases/default/auth.ts"
import { everyplaceWorkspaces as spaces, teleproxyReaders as readers, teleproxyReports as reports } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { etagMatches, ownWorkspace, ownWorkspaceQuery, parseIfNoneMatch, withBatchGate, type Db } from "./everyplace.ts"
import { bearerToken, sha256 } from "./tokens.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"

export const ReaderAction = v.strictObject({ action: v.picklist(["create", "revoke"]) })

const summaryTag = sql<string>`case when ${reports.snapshot} is null then 'empty' else ${reports.snapshot} || ':' || ${reports.updatedAt} end`

function summaryMatchedSql(ifNoneMatch: string | null) {
  const { wildcard, digests } = parseIfNoneMatch(ifNoneMatch)
  if (wildcard) return sql`1`
  if (digests.length === 1) return sql`${summaryTag} is ${digests[0]}`
  if (digests.length > 1) return sql`coalesce(${summaryTag} in (select value from json_each(${JSON.stringify(digests)})), 0)`
  return null
}

async function readSummaryRow(
  db: Db,
  authorization: string | null,
  users: string,
  member: (person: { email: string; emailVerified: boolean }) => boolean,
  ifNoneMatch: string | null = null,
) {
  const token = bearerToken(authorization, /^Bearer (epq_[a-f0-9-]+)$/i)
  const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid Teleproxy read key." })
  if (!token) throw unauthorized()
  const matched = summaryMatchedSql(ifNoneMatch)
  const [row] = await db.select({
    owner: { id: user.id, email: user.email, emailVerified: user.emailVerified },
    updatedAt: reports.updatedAt,
    tag: summaryTag.as("tag"),
    accounts: matched
      ? sql<typeof reports.$inferSelect.accounts | null>`case when ${matched} then null else ${reports.accounts} end`.mapWith(reports.accounts).as("accounts")
      : reports.accounts,
  })
    .from(readers)
    .innerJoin(spaces, eq(spaces.id, readers.workspaceId))
    .innerJoin(user, eq(user.id, spaces.userId))
    .leftJoin(reports, eq(reports.machineId, spaces.primaryMachineId))
    .where(eq(readers.tokenHash, await sha256(token)))
  if (!row || !canUseTeleproxy(row.owner.id, users) || !member(row.owner)) throw unauthorized()
  return row
}

export async function manageReader(db: Db, userId: string, workspaceId: string, users: string, action: v.InferOutput<typeof ReaderAction>["action"], by: Actor = OWNER) {
  if (!canUseTeleproxy(userId, users)) {
    await ownWorkspace(db, userId, workspaceId)
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  }
  if (action === "revoke") {
    const { allowed } = await withBatchGate(
      db,
      () => ownWorkspaceQuery(db, userId, workspaceId),
      d => withHistory(d, () => db.delete(readers).where(and(eq(readers.workspaceId, workspaceId), exists(ownWorkspaceQuery(db, userId, workspaceId)))),
        { workspaceId, type: "teleproxy.reader.changed", data: { created: false } }, by),
    )
    if (!allowed) throw new HTTPError({ status: 404, message: "No profile with that id." })
    return { token: null }
  }
  const token = "epq_" + crypto.randomUUID()
  const tokenHash = await sha256(token)
  const { allowed, result: created } = await withBatchGate(
    db,
    () => ownWorkspaceQuery(db, userId, workspaceId),
    d => withHistory(d, () => db.all<{ id: string }>(sql`
      INSERT OR IGNORE INTO ${readers} (workspace_id, token_hash)
      SELECT ${spaces.id}, ${tokenHash} FROM ${spaces}
      WHERE ${spaces.id} = ${workspaceId} AND ${spaces.userId} = ${userId}
      RETURNING workspace_id AS id
    `), { workspaceId, type: "teleproxy.reader.changed", data: { created: true } }, by),
  )
  if (!allowed) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (!created[0]) throw new HTTPError({ status: 409, message: "Revoke the current key before creating another." })
  return { token }
}

export async function teleproxySummary(db: Db, authorization: string | null, users: string, member: (person: { email: string; emailVerified: boolean }) => boolean) {
  const row = await readSummaryRow(db, authorization, users, member)
  return { updatedAt: row.updatedAt, accounts: (row.accounts ?? []).map(({ eligible: _eligible, retriesAt: _retriesAt, ...account }) => account) }
}

export async function teleproxySummaryResponse(db: Db, request: Request, users: string, member: (person: { email: string; emailVerified: boolean }) => boolean) {
  const ifNoneMatch = request.headers.get("if-none-match")
  const row = await readSummaryRow(db, request.headers.get("authorization"), users, member, ifNoneMatch)
  const etag = `"${row.tag}"`
  const cacheControl = "private, no-store"
  if (etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers: { "cache-control": cacheControl, etag } })
  }
  const summary = { updatedAt: row.updatedAt, accounts: (row.accounts ?? []).map(({ eligible: _eligible, retriesAt: _retriesAt, ...account }) => account) }
  return new Response(JSON.stringify(summary), { status: 200, headers: { "content-type": "application/json", "cache-control": cacheControl, etag } })
}
