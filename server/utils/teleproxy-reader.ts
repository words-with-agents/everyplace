import { eq } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { user } from "../databases/default/auth.ts"
import { everyplaceWorkspaces as spaces, teleproxyReaders as readers, teleproxyReports as reports } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { etagMatches, ownWorkspace, type Db } from "./everyplace.ts"
import { bearerToken, sha256 } from "./tokens.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"

export const ReaderAction = v.strictObject({ action: v.picklist(["create", "revoke"]) })

export async function manageReader(db: Db, userId: string, workspaceId: string, users: string, action: v.InferOutput<typeof ReaderAction>["action"], by: Actor = OWNER) {
  await ownWorkspace(db, userId, workspaceId)
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  if (action === "revoke") {
    await withHistory(db, () => db.delete(readers).where(eq(readers.workspaceId, workspaceId)),
      { workspaceId, type: "teleproxy.reader.changed", data: { created: false } }, by)
    return { token: null }
  }
  const token = "epq_" + crypto.randomUUID()
  const tokenHash = await sha256(token)
  const [created] = await withHistory(db, () => db.insert(readers).values({ workspaceId, tokenHash })
    .onConflictDoNothing().returning({ id: readers.workspaceId }), { workspaceId, type: "teleproxy.reader.changed", data: { created: true } }, by)
  if (!created) throw new HTTPError({ status: 409, message: "Revoke the current key before creating another." })
  return { token }
}

export async function teleproxySummary(db: Db, authorization: string | null, users: string, member: (person: { email: string; emailVerified: boolean }) => boolean) {
  const token = bearerToken(authorization, /^Bearer (epq_[a-f0-9-]+)$/i)
  const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid Teleproxy read key." })
  if (!token) throw unauthorized()
  const [row] = await db.select({ owner: { id: user.id, email: user.email, emailVerified: user.emailVerified }, updatedAt: reports.updatedAt, accounts: reports.accounts })
    .from(readers)
    .innerJoin(spaces, eq(spaces.id, readers.workspaceId))
    .innerJoin(user, eq(user.id, spaces.userId))
    .leftJoin(reports, eq(reports.machineId, spaces.primaryMachineId))
    .where(eq(readers.tokenHash, await sha256(token)))
  if (!row || !canUseTeleproxy(row.owner.id, users) || !member(row.owner)) throw unauthorized()
  return { updatedAt: row.updatedAt, accounts: (row.accounts ?? []).map(({ eligible: _eligible, ...account }) => account) }
}

export async function teleproxySummaryResponse(db: Db, request: Request, users: string, member: (person: { email: string; emailVerified: boolean }) => boolean) {
  const summary = await teleproxySummary(db, request.headers.get("authorization"), users, member)
  const body = JSON.stringify(summary)
  const etag = `W/"${await sha256(body)}"`
  const cacheControl = "private, no-store"
  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { "cache-control": cacheControl, etag } })
  }
  return new Response(body, { status: 200, headers: { "content-type": "application/json", "cache-control": cacheControl, etag } })
}
