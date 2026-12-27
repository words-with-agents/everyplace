import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { ResetBody, TeleproxyReport, type ProxyAccount, type ProxyReport } from "../../shared/teleproxy.ts"
import { everyplaceMachines, everyplaceWorkspaces, teleproxyReaders, teleproxyReports as reports } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { REMOVED_COMPUTER_MESSAGE, resolveMachineWhere, type MachineAuth } from "./device-inline.ts"
import { batchQueries, etagMatches, parseIfNoneMatch, teleproxyPrimary, type Db } from "./everyplace.ts"
import { OWNER, recordHistory, recordHistoryBatch, withHistory, type Actor, type HistoryBatchItem } from "./history.ts"

export const DeviceQuotaBody = v.variant("action", [
  v.strictObject({ action: v.literal("report"), ...TeleproxyReport.entries }),
  v.strictObject({ action: v.literal("claim"), snapshot: ResetBody.entries.snapshot }),
  v.strictObject({
    action: v.literal("finish"), request: v.pipe(v.string(), v.uuid()),
    report: v.nullable(TeleproxyReport),
    outcome: v.optional(v.literal("not_applied")),
  }),
])

const conflict = () => new HTTPError({ status: 409, message: "Check the latest account limits and try again." })
const primary = (db: Db, machineId: string) => exists(db.select({ id: everyplaceWorkspaces.id })
  .from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.primaryMachineId, machineId)))

export async function readTeleproxy(db: Db, userId: string, workspaceId: string, users: string) {
  const [row] = await db.select({
    workspaceId: everyplaceWorkspaces.id,
    report: reports,
  }).from(everyplaceWorkspaces)
    .leftJoin(reports, eq(reports.machineId, everyplaceWorkspaces.primaryMachineId))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  return row.report ?? null
}

export const TELEPROXY_CACHE_CONTROL = "private, no-cache"

const teleproxyTag = sql<string>`case when ${reports.machineId} is null then 'empty' else ${reports.machineId} || ':' || ${reports.snapshot} || ':' || ${reports.updatedAt} end || ':' || case when ${teleproxyReaders.workspaceId} is null then '0' else '1' end || case when ${reports.reset} is null then '' else ':' || hex(${reports.reset}) end`

function teleproxyMatchedSql(ifNoneMatch: string | null) {
  const { wildcard, digests } = parseIfNoneMatch(ifNoneMatch)
  if (wildcard) return sql`1`
  if (digests.length === 1) return sql`${teleproxyTag} is ${digests[0]}`
  if (digests.length > 1) return sql`coalesce(${teleproxyTag} in (select value from json_each(${JSON.stringify(digests)})), 0)`
  return null
}

export type TeleproxyWorkspaceResponse =
  | { status: 304; etag: string }
  | { status: 200; etag: string; body: { report: typeof reports.$inferSelect | null; hasReader: boolean } }

export async function readTeleproxyWithReaderResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  users: string,
  ifNoneMatch: string | null = null,
): Promise<TeleproxyWorkspaceResponse> {
  const matched = teleproxyMatchedSql(ifNoneMatch)
  const [row] = await db.select({
    workspaceId: everyplaceWorkspaces.id,
    machineId: reports.machineId,
    snapshot: reports.snapshot,
    updatedAt: reports.updatedAt,
    accounts: matched
      ? sql<typeof reports.$inferSelect.accounts | null>`case when ${matched} then null else ${reports.accounts} end`.mapWith(reports.accounts).as("accounts")
      : reports.accounts,
    reset: reports.reset,
    readerWorkspaceId: teleproxyReaders.workspaceId,
    tag: teleproxyTag.as("tag"),
  }).from(everyplaceWorkspaces)
    .leftJoin(reports, eq(reports.machineId, everyplaceWorkspaces.primaryMachineId))
    .leftJoin(teleproxyReaders, eq(teleproxyReaders.workspaceId, everyplaceWorkspaces.id))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  const etag = `"${row.tag}"`
  if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
  const report = row.machineId !== null && row.snapshot !== null && row.updatedAt !== null && row.accounts !== null
    ? { machineId: row.machineId, snapshot: row.snapshot, updatedAt: row.updatedAt, accounts: row.accounts, reset: row.reset }
    : null
  return { status: 200, etag, body: { report, hasReader: Boolean(row.readerWorkspaceId) } }
}

export async function readTeleproxyWithReader(db: Db, userId: string, workspaceId: string, users: string) {
  const result = await readTeleproxyWithReaderResponse(db, userId, workspaceId, users)
  if (result.status !== 200) throw new HTTPError({ status: 500, message: "Unexpected conditional response." })
  return result.body
}

export async function queueReset(db: Db, userId: string, workspaceId: string, users: string, body: v.InferOutput<typeof ResetBody>, by: Actor = OWNER) {
  const report = await readTeleproxy(db, userId, workspaceId, users)
  const account = report?.accounts.find(row => row.id === body.account)
  const now = Date.now()
  if (!report || report.snapshot !== body.snapshot || !account?.eligible || !account.credits || account.provider !== "codex"
    || account.state !== "ready" || now - report.updatedAt >= 240_000 || now - account.checkedAt > 360_000)
    throw conflict()
  const reset = { id: crypto.randomUUID(), account: account.id, requestedAt: now, state: "queued" as const }
  const [queued] = await withHistory(db, () => db.update(reports).set({ reset }).where(and(
    eq(reports.machineId, report.machineId), primary(db, report.machineId), eq(reports.snapshot, report.snapshot), isNull(reports.reset),
  )).returning({ id: reports.machineId }),
  { workspaceId, type: "teleproxy.reset.requested", data: { request: reset.id }, subject: `account:${account.id}`, label: account.name, machineId: report.machineId, at: now }, by)
  if (!queued) throw conflict()
  return reset
}

async function saveReport(db: Db, machineId: string, { snapshot, accounts }: ProxyReport, workspaceId?: string) {
  const updatedAt = Date.now()
  const [prevRows, savedRows] = await batchQueries(db, [
    workspaceId
      ? () => db.select({ accounts: reports.accounts, updatedAt: reports.updatedAt })
          .from(reports).where(eq(reports.machineId, machineId))
      : () => db.select({ workspaceId: everyplaceMachines.workspaceId, accounts: reports.accounts, updatedAt: reports.updatedAt })
          .from(everyplaceMachines).leftJoin(reports, eq(reports.machineId, everyplaceMachines.id)).where(eq(everyplaceMachines.id, machineId)),
    () => db.insert(reports).values({ machineId, snapshot, updatedAt, accounts })
      .onConflictDoUpdate({
        target: reports.machineId,
        set: { snapshot, updatedAt, accounts, reset: null },
        setWhere: or(isNull(reports.reset), sql`json_extract(${reports.reset}, '$.state') in ('applied', 'not_applied', 'unconfirmed')`,
          sql`json_extract(${reports.reset}, '$.requestedAt') < ${updatedAt - 180_000}`),
      }).returning({ snapshot: reports.snapshot }),
  ] as const)
  if (!savedRows[0]) throw conflict()
  const prev = prevRows[0] as { workspaceId?: string; accounts: ProxyAccount[] | null; updatedAt: number | null } | undefined
  const targetWorkspace = workspaceId ?? prev?.workspaceId
  if (targetWorkspace) {
    await reportHistory(db, targetWorkspace, machineId, prev ?? { accounts: null, updatedAt: null }, accounts, updatedAt)
  }
  return { stored: true }
}

const WINDOW = 600_000
const HOUR = 3_600_000
const minutes = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5))

/**
 * The requests of the hour that just closed, from the account's ten-minute windows. The windows carry the
 * computer's local clock, so they count only when they run back from now without a gap and their minutes match ours.
 */
export function closedHour(activity: ProxyAccount["activity"], at: number) {
  const last = activity.at(-1)
  if (!last || minutes(last.time) % 60 !== new Date(at).getUTCMinutes() - new Date(at).getUTCMinutes() % 10) return null
  const contiguous = activity.every((row, i) => i === 0 || minutes(activity[i - 1]!.time.slice(6)) === minutes(row.time))
  if (!contiguous) return null
  const hour = Math.floor(at / HOUR) - 1
  const windows = activity.filter((_, i) => Math.floor((Math.floor(at / WINDOW) - (activity.length - 1 - i)) * WINDOW / HOUR) === hour)
  if (windows.length !== HOUR / WINDOW) return null
  const ok = windows.reduce((sum, row) => sum + row.success, 0)
  const failed = windows.reduce((sum, row) => sum + row.failed, 0)
  return ok + failed ? { hour, ok, failed } : null
}

/** Records account state changes, and once an hour each account's requests in the hour before. */
async function reportHistory(db: Db, workspaceId: string, machineId: string,
  previous: { accounts: ProxyAccount[] | null; updatedAt: number | null }, accounts: ProxyAccount[], at: number) {
  const by: Actor = `machine:${machineId}`
  const before = new Map((previous.accounts ?? []).map(account => [account.id, account]))
  const events: HistoryBatchItem[] = [
    ...accounts.filter(account => before.get(account.id)?.state !== account.state)
      .map(account => ({
        input: { workspaceId, type: "teleproxy.account.changed" as const, data: { from: before.get(account.id)?.state ?? null, to: account.state }, subject: `account:${account.id}`, label: account.name, machineId, at },
        actor: by,
      })),
    ...[...before.values()].filter(old => !accounts.some(account => account.id === old.id))
      .map(account => ({
        input: { workspaceId, type: "teleproxy.account.changed" as const, data: { from: account.state, to: null }, subject: `account:${account.id}`, label: account.name, machineId, at },
        actor: by,
      })),
  ]
  if (!previous.updatedAt || Math.floor(previous.updatedAt / HOUR) !== Math.floor(at / HOUR)) {
    for (const account of accounts) {
      const data = closedHour(account.activity, at)
      if (data) {
        events.push({
          input: { workspaceId, type: "teleproxy.hourly", data, subject: `account:${account.id}`, label: account.name, machineId, at: (data.hour + 1) * HOUR },
          actor: by,
          seed: `${account.id}:${data.hour}`,
        })
      }
    }
  }
  await recordHistoryBatch(db, events)
}

export async function deviceQuota(db: Db, machineId: string, body: v.InferOutput<typeof DeviceQuotaBody>, workspaceId?: string) {
  if (body.action === "report") return saveReport(db, machineId, body, workspaceId)
  const claiming = body.action === "claim"
  const refreshed = !claiming && !body.outcome ? body.report : null
  const [updated] = await db.update(reports).set({
    ...(refreshed ? { ...refreshed, updatedAt: Date.now() } : {}),
    reset: sql`json_set(${reports.reset}, '$.state', ${claiming ? "running" : body.outcome ?? (refreshed ? "applied" : "unconfirmed")})`,
  }).where(and(
    eq(reports.machineId, machineId), primary(db, machineId),
    sql`json_extract(${reports.reset}, '$.state') = ${claiming ? "queued" : "running"}`,
    claiming
      ? and(eq(reports.snapshot, body.snapshot), sql`json_extract(${reports.reset}, '$.requestedAt') >= ${Date.now() - 60_000}`)
      : sql`json_extract(${reports.reset}, '$.id') = ${body.request}`,
  )).returning({ reset: reports.reset })
  const reset = updated?.reset
  if (reset && !claiming) {
    const targetWorkspace = workspaceId ?? (await db.select({ workspaceId: everyplaceMachines.workspaceId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, machineId)))[0]!.workspaceId
    await recordHistory(db, { workspaceId: targetWorkspace, type: "teleproxy.reset.finished", data: { request: reset.id, outcome: reset.state as "applied" | "not_applied" | "unconfirmed" },
      subject: `account:${reset.account}`, machineId }, `machine:${machineId}`)
  }
  return { reset: reset ?? null }
}

const allowedTeleproxyUsers = (users: string) => users.split(",").map(id => id.trim()).filter(Boolean)

/**
 * Authenticates the primary Teleproxy computer and applies a report, claim, or finish in one D1 batch.
 * Preserves exact 401/403 precedence even when the request body is invalid.
 */
export async function deviceQuotaFromToken(db: Db, auth: MachineAuth, users: string, rawBody: unknown) {
  const where = await resolveMachineWhere(auth)
  const parsed = v.safeParse(DeviceQuotaBody, rawBody)
  if (!parsed.success) {
    await teleproxyPrimary(db, where, users)
    throw new HTTPError({ status: 400, message: "Invalid Teleproxy report." })
  }
  const body = parsed.output
  const allowed = allowedTeleproxyUsers(users)
  if (!allowed.length) {
    await teleproxyPrimary(db, where, users)
  }
  const primaryAndAllowed = and(
    where,
    eq(everyplaceWorkspaces.primaryMachineId, everyplaceMachines.id),
    inArray(everyplaceWorkspaces.userId, allowed),
  )

  if (body.action === "report") {
    const updatedAt = Date.now()
    const resetReplaceable = or(
      isNull(reports.reset),
      sql`json_extract(${reports.reset}, '$.state') in ('applied', 'not_applied', 'unconfirmed')`,
      sql`json_extract(${reports.reset}, '$.requestedAt') < ${updatedAt - 180_000}`,
    )
    const [rows, savedRows] = await batchQueries(db, [
      () => db.select({
        machineId: everyplaceMachines.id,
        skillsOnly: everyplaceMachines.skillsOnly,
        claudeFallback: everyplaceMachines.claudeFallback,
        workspaceId: everyplaceMachines.workspaceId,
        userId: everyplaceWorkspaces.userId,
        primaryMachineId: everyplaceWorkspaces.primaryMachineId,
        prevAccounts: reports.accounts,
        prevUpdatedAt: reports.updatedAt,
      }).from(everyplaceMachines)
        .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
        .leftJoin(reports, eq(reports.machineId, everyplaceMachines.id))
        .where(where),
      () => db.all<{ snapshot: string }>(sql`
        INSERT INTO ${reports} (machine_id, snapshot, updated_at, accounts)
        SELECT ${everyplaceMachines.id}, ${body.snapshot}, ${updatedAt}, ${JSON.stringify(body.accounts)}
        FROM ${everyplaceMachines}
        INNER JOIN ${everyplaceWorkspaces} ON ${everyplaceWorkspaces.id} = ${everyplaceMachines.workspaceId}
        WHERE ${primaryAndAllowed}
        ON CONFLICT (machine_id) DO UPDATE SET
          snapshot = excluded.snapshot,
          updated_at = excluded.updated_at,
          accounts = excluded.accounts,
          reset = NULL
        WHERE ${resetReplaceable}
        RETURNING snapshot
      `),
    ] as const)
    const row = rows[0]
    if (!row) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
    if (!canUseTeleproxy(row.userId, users))
      throw new HTTPError({ status: 403, message: "Teleproxy is disabled for this profile." })
    if (row.primaryMachineId !== row.machineId)
      throw new HTTPError({ status: 403, message: "Run this command on the primary server selected in Teleproxy." })
    if (!savedRows[0]) throw conflict()
    await reportHistory(db, row.workspaceId, row.machineId, { accounts: row.prevAccounts, updatedAt: row.prevUpdatedAt }, body.accounts, updatedAt)
    return { stored: true, claudeFallback: (!row.skillsOnly && row.claudeFallback) || null }
  }

  const claiming = body.action === "claim"
  const refreshed = !claiming && !body.outcome ? body.report : null
  const finishOutcome: "applied" | "not_applied" | "unconfirmed" = !claiming ? (body.outcome ?? (refreshed ? "applied" : "unconfirmed")) : "unconfirmed"
  const [rows, updatedRows] = await batchQueries(db, [
    () => db.select({
      machineId: everyplaceMachines.id,
      workspaceId: everyplaceMachines.workspaceId,
      userId: everyplaceWorkspaces.userId,
      primaryMachineId: everyplaceWorkspaces.primaryMachineId,
    }).from(everyplaceMachines)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
      .where(where),
    () => db.update(reports).set({
      ...(refreshed ? { ...refreshed, updatedAt: Date.now() } : {}),
      reset: sql`json_set(${reports.reset}, '$.state', ${claiming ? "running" : finishOutcome})`,
    }).where(and(
      inArray(
        reports.machineId,
        db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
          .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
          .where(primaryAndAllowed),
      ),
      sql`json_extract(${reports.reset}, '$.state') = ${claiming ? "queued" : "running"}`,
      claiming
        ? and(eq(reports.snapshot, body.snapshot), sql`json_extract(${reports.reset}, '$.requestedAt') >= ${Date.now() - 60_000}`)
        : sql`json_extract(${reports.reset}, '$.id') = ${body.request}`,
    )).returning({ reset: reports.reset }),
  ] as const)
  const row = rows[0]
  if (!row) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (!canUseTeleproxy(row.userId, users))
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled for this profile." })
  if (row.primaryMachineId !== row.machineId)
    throw new HTTPError({ status: 403, message: "Run this command on the primary server selected in Teleproxy." })
  const reset = updatedRows[0]?.reset
  if (reset && !claiming) {
    await recordHistory(db, {
      workspaceId: row.workspaceId,
      type: "teleproxy.reset.finished",
      data: { request: reset.id, outcome: finishOutcome },
      subject: `account:${reset.account}`,
      machineId: row.machineId,
    }, `machine:${row.machineId}`)
  }
  return { reset: reset ?? null }
}
