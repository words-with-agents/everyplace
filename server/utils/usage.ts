import { and, asc, eq, gte, ne, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { everyplaceMachines, everyplaceUsage, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import type { UsageBody, UsageQuery } from "./everyplace-schemas.ts"
import { batchQueries, ownWorkspace, ownWorkspaceQuery, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"

const USAGE_DAYS = 90
const DAY_MS = 86_400_000
const CLOCK_SKEW_MS = 5 * 60_000
const CLEANUP_BATCH = 100

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function usageWindow(now: number, days = USAGE_DAYS) {
  return { first: utcDay(now - (days - 1) * DAY_MS), today: utcDay(now) }
}

export function checkUsageDates(days: string[], updatedAt: number, now: number) {
  const { first, today } = usageWindow(now)
  for (const day of days) {
    if (day < first || day > today) throw new HTTPError({ status: 422, message: `Send only the last ${USAGE_DAYS} UTC days.` })
    if (updatedAt < Date.parse(day) || updatedAt > now + CLOCK_SKEW_MS)
      throw new HTTPError({ status: 422, message: "updatedAt is before that day or in the future." })
  }
  return first
}

export async function saveUsage(db: Db, machineId: string, body: InferOutput<typeof UsageBody>, now = Date.now()) {
  const first = checkUsageDates([body.day], body.updatedAt, now)
  const [stored] = await batchQueries(db, [
    () => db.insert(everyplaceUsage)
      .values({ machineId, day: body.day, updatedAt: body.updatedAt, rows: body.rows })
      .onConflictDoUpdate({
        target: [everyplaceUsage.machineId, everyplaceUsage.day],
        set: { updatedAt: sql`excluded.updated_at`, rows: sql`excluded.rows` },
        setWhere: sql`excluded.updated_at > ${everyplaceUsage.updatedAt}`,
      })
      .returning({ day: everyplaceUsage.day }),
    () => db.delete(everyplaceUsage)
      .where(sql`rowid IN (SELECT rowid FROM ${everyplaceUsage} WHERE ${everyplaceUsage.day} < ${first} LIMIT ${CLEANUP_BATCH})`),
  ] as const)
  return { stored: stored.length > 0 }
}

type Query = InferOutput<typeof UsageQuery>

function snapshots(db: Db, { id, machineId, day }: Query, now: number, days: number) {
  return db.select({ machineId: everyplaceUsage.machineId, day: everyplaceUsage.day, rows: everyplaceUsage.rows })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .where(and(
      eq(everyplaceMachines.workspaceId, id),
      gte(everyplaceUsage.day, usageWindow(now, days).first),
      machineId ? eq(everyplaceUsage.machineId, machineId) : undefined,
      day ? eq(everyplaceUsage.day, day) : undefined,
    ))
    .orderBy(asc(everyplaceUsage.day), asc(everyplaceUsage.machineId))
}

export async function workspaceUsage(db: Db, userId: string, workspaceId: string, now = Date.now(), range = USAGE_DAYS) {
  const [owned, days] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => snapshots(db, { id: workspaceId }, now, range),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { rows: days.flatMap((d) => d.rows.map((row) => ({ ...row, day: d.day, machineId: d.machineId }))) }
}

export async function setAgentUsageAccess(db: Db, userId: string, id: string, enabled: boolean, by: Actor = OWNER) {
  const [updated] = await withHistory(db, () => db.update(everyplaceWorkspaces).set({ agentUsageAccess: enabled })
    .where(and(eq(everyplaceWorkspaces.id, id), eq(everyplaceWorkspaces.userId, userId)))
    .returning({ enabled: everyplaceWorkspaces.agentUsageAccess }), { workspaceId: id, type: "access.usage.changed", data: { enabled } }, by)
  if (!updated) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return updated
}

export function usageAccessQuery(db: Db, userId: string, id: string, surface: "console" | "oauth") {
  return db.select({ id: everyplaceWorkspaces.id })
    .from(everyplaceWorkspaces)
    .where(and(
      eq(everyplaceWorkspaces.id, id),
      eq(everyplaceWorkspaces.userId, userId),
      surface === "oauth" ? and(ne(everyplaceWorkspaces.agentAccess, "off"), eq(everyplaceWorkspaces.agentUsageAccess, true)) : undefined,
    ))
}

export async function checkUsageAccess(db: Db, userId: string, id: string, surface: "console" | "oauth") {
  const workspace = await ownWorkspace(db, userId, id)
  if (surface === "oauth" && (workspace.agentAccess === "off" || !workspace.agentUsageAccess))
    throw new HTTPError({ status: 404, message: "No profile with that id." })
  return workspace
}

export async function usagePageForWorkspace(db: Db, query: Query, now = Date.now()) {
  const page = query.page ?? 1
  const [snapshot, next] = await snapshots(db, query, now, 30).limit(2).offset(page - 1)
  return { snapshot: snapshot ?? null, nextPage: next ? page + 1 : null }
}

// Each snapshot is bounded to 256 groups. Console and the OAuth connector have separate grants.
export async function usagePage(db: Db, userId: string, query: Query, surface: "console" | "oauth", now = Date.now()) {
  const page = query.page ?? 1
  const [owned, [snapshot, next]] = await batchQueries(db, [
    () => usageAccessQuery(db, userId, query.id, surface),
    () => snapshots(db, query, now, 30).limit(2).offset(page - 1),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { snapshot: snapshot ?? null, nextPage: next ? page + 1 : null }
}
