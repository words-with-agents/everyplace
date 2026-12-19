import { and, eq, exists, isNull, or, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { ResetBody, TeleproxyReport, type ProxyReport } from "../../shared/teleproxy.ts"
import { everyplaceWorkspaces, teleproxyReaders, teleproxyReports as reports } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import type { Db } from "./everyplace.ts"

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

export async function readTeleproxyWithReader(db: Db, userId: string, workspaceId: string, users: string) {
  const [row] = await db.select({
    workspaceId: everyplaceWorkspaces.id,
    report: reports,
    readerWorkspaceId: teleproxyReaders.workspaceId,
  }).from(everyplaceWorkspaces)
    .leftJoin(reports, eq(reports.machineId, everyplaceWorkspaces.primaryMachineId))
    .leftJoin(teleproxyReaders, eq(teleproxyReaders.workspaceId, everyplaceWorkspaces.id))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  return { report: row.report ?? null, hasReader: Boolean(row.readerWorkspaceId) }
}

export async function queueReset(db: Db, userId: string, workspaceId: string, users: string, body: v.InferOutput<typeof ResetBody>) {
  const report = await readTeleproxy(db, userId, workspaceId, users)
  const account = report?.accounts.find(row => row.id === body.account)
  const now = Date.now()
  if (!report || report.snapshot !== body.snapshot || !account?.eligible || !account.credits || account.provider !== "codex"
    || account.state !== "ready" || now - report.updatedAt >= 240_000 || now - account.checkedAt > 360_000)
    throw conflict()
  const reset = { id: crypto.randomUUID(), account: account.id, requestedAt: now, state: "queued" as const }
  const [queued] = await db.update(reports).set({ reset }).where(and(
    eq(reports.machineId, report.machineId), primary(db, report.machineId), eq(reports.snapshot, report.snapshot), isNull(reports.reset),
  )).returning({ id: reports.machineId })
  if (!queued) throw conflict()
  return reset
}

async function saveReport(db: Db, machineId: string, { snapshot, accounts, link }: ProxyReport) {
  const linkThumbprint = link ?? null
  const updatedAt = Date.now()
  const [saved] = await db.insert(reports).values({ machineId, snapshot, updatedAt, accounts, linkThumbprint })
    .onConflictDoUpdate({
      target: reports.machineId,
      set: { snapshot, updatedAt, accounts, linkThumbprint, reset: null },
      setWhere: or(isNull(reports.reset), sql`json_extract(${reports.reset}, '$.state') in ('applied', 'not_applied', 'unconfirmed')`,
        sql`json_extract(${reports.reset}, '$.requestedAt') < ${updatedAt - 180_000}`),
    }).returning({ snapshot: reports.snapshot })
  if (!saved) throw conflict()
  return { stored: true }
}

export async function deviceQuota(db: Db, machineId: string, body: v.InferOutput<typeof DeviceQuotaBody>) {
  if (body.action === "report") return saveReport(db, machineId, body)
  const claiming = body.action === "claim"
  const refreshed = !claiming && !body.outcome ? body.report : null
  const [updated] = await db.update(reports).set({
    ...(refreshed ? { snapshot: refreshed.snapshot, accounts: refreshed.accounts, linkThumbprint: refreshed.link ?? null, updatedAt: Date.now() } : {}),
    reset: sql`json_set(${reports.reset}, '$.state', ${claiming ? "running" : body.outcome ?? (refreshed ? "applied" : "unconfirmed")})`,
  }).where(and(
    eq(reports.machineId, machineId), primary(db, machineId),
    sql`json_extract(${reports.reset}, '$.state') = ${claiming ? "queued" : "running"}`,
    claiming
      ? and(eq(reports.snapshot, body.snapshot), sql`json_extract(${reports.reset}, '$.requestedAt') >= ${Date.now() - 60_000}`)
      : sql`json_extract(${reports.reset}, '$.id') = ${body.request}`,
  )).returning({ reset: reports.reset })
  return { reset: updated?.reset ?? null }
}
