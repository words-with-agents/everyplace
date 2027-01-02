import type { McpFeedbackReport } from "@vite-hub/mcp"
import { and, asc, between, eq, exists, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { limitationReport } from "../../cli/src/usage/limitations.mjs"
import { workflowWindow } from "../../cli/src/usage/workflow-report.mjs"
import type { Contribution, FleetFilters, LimitationBody, LimitationQuery, ProductQuery } from "./everyplace-schemas.ts"
import { directLimitations as reports, everyplaceMachines, everyplaceWorkspaces as spaces, everyplaceLimitations, everyplaceWorkflows } from "../databases/default/everyplace.ts"
import { REMOVED_COMPUTER_MESSAGE, SKILLS_ONLY_MESSAGE, resolveMachineWhere, type MachineAuth } from "./device-inline.ts"
import { batchQueries, etagMatches, ownWorkspaceQuery, type Db } from "./everyplace.ts"
import { sha256 } from "./tokens.ts"
import { usageAccessQuery, usageWindow } from "./usage.ts"
import { rawWorkflowDaysQuery, saveDays, saveDaysFromToken } from "./workflows.ts"

export const LIMITATIONS_CACHE_CONTROL = "private, no-cache"

export function saveLimitations(db: Db, machineId: string, body: InferOutput<typeof LimitationBody>, now = Date.now()) {
  return saveDays(db, everyplaceLimitations, machineId, body, body.limitations.rows, now)
}

export function saveLimitationsFromToken(db: Db, auth: MachineAuth, body: InferOutput<typeof LimitationBody>, now = Date.now()) {
  return saveDaysFromToken(db, everyplaceLimitations, auth, body, body.limitations.rows, now)
}

type Filters = InferOutput<typeof FleetFilters>
type FleetReport = ReturnType<typeof buildFleetCounts>

export type FleetLimitationsResponse =
  | { status: 304; etag: string }
  | { status: 200; etag: string; body: FleetReport }

interface LimitationMeta {
  count: number
  maxUpdatedAt: number
  sumUpdatedAt: string
  minMachineId: string
  maxMachineId: string
}

function fullMachinesQuery(db: Db, id: string, from: string, to: string) {
  const ld = alias(everyplaceLimitations, "ld")
  return db.select({
    id: everyplaceMachines.id,
    name: everyplaceMachines.name,
    reporting: sql<boolean>`${exists(
      db.select({ one: sql`1` }).from(ld).where(and(eq(ld.machineId, everyplaceMachines.id), between(ld.day, from, to))),
    )}`.mapWith(Boolean).as("reporting"),
  }).from(everyplaceMachines)
    .where(and(eq(everyplaceMachines.workspaceId, id), eq(everyplaceMachines.skillsOnly, false)))
    .orderBy(asc(everyplaceMachines.id))
}

function limitationMetaQuery(db: Db, id: string, from: string, to: string, machineId?: string) {
  return db.select({
    count: sql<number>`count(*)`.mapWith(Number),
    maxUpdatedAt: sql<number>`coalesce(max(${everyplaceLimitations.updatedAt}), 0)`.mapWith(Number),
    sumUpdatedAt: sql<string>`cast(coalesce(sum(${everyplaceLimitations.updatedAt}), 0) as text)`,
    minMachineId: sql<string>`coalesce(min(${everyplaceLimitations.machineId}), '')`,
    maxMachineId: sql<string>`coalesce(max(${everyplaceLimitations.machineId}), '')`,
  }).from(everyplaceLimitations)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceLimitations.machineId))
    .where(and(
      eq(everyplaceMachines.workspaceId, id),
      eq(everyplaceMachines.skillsOnly, false),
      between(everyplaceLimitations.day, from, to),
      machineId ? eq(everyplaceLimitations.machineId, machineId) : undefined,
    ))
}

function metaFromLimitationSnapshots(
  snapshots: readonly { machineId: string; machineName: string; day: string | null; updatedAt: number | null; reporting?: boolean }[],
) {
  const machines = new Map<string, { name: string; reporting: boolean }>()
  let count = 0
  let maxUpdatedAt = 0
  let sumUpdatedAt = 0n
  let minMachineId = ""
  let maxMachineId = ""
  for (const s of snapshots) {
    const reporting = s.reporting ?? (s.day !== null)
    const existing = machines.get(s.machineId)
    if (!existing) machines.set(s.machineId, { name: s.machineName, reporting })
    else if (reporting && !existing.reporting) existing.reporting = true
    if (s.day === null) continue
    count++
    const at = s.updatedAt ?? 0
    if (at > maxUpdatedAt) maxUpdatedAt = at
    sumUpdatedAt += BigInt(at)
    if (!minMachineId || s.machineId < minMachineId) minMachineId = s.machineId
    if (!maxMachineId || s.machineId > maxMachineId) maxMachineId = s.machineId
  }
  const sortedMachines = [...machines].map(([id, { name, reporting }]) => ({ id, name, reporting }))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return {
    machines: sortedMachines,
    meta: { count, maxUpdatedAt, sumUpdatedAt: sumUpdatedAt.toString(), minMachineId, maxMachineId } satisfies LimitationMeta,
  }
}

async function formatLimitationsEtag(
  machines: readonly { id: string; name: string; reporting: boolean }[],
  meta: LimitationMeta | undefined,
  scopeKey: string,
) {
  const m = meta ?? { count: 0, maxUpdatedAt: 0, sumUpdatedAt: "0", minMachineId: "", maxMachineId: "" }
  const machineKey = machines.map(row => `${row.id}\x01${row.name}\x01${row.reporting ? 1 : 0}`).join("\x02")
  const digest = await sha256(`${scopeKey}\0${machineKey}\0${m.count}\0${m.maxUpdatedAt}\0${m.sumUpdatedAt}\0${m.minMachineId}\0${m.maxMachineId}`)
  return `W/"${digest}"`
}

function limitationsScopeKey(id: string, from: string, to: string, surface: "console" | "oauth" | "device", query: Filters) {
  return JSON.stringify({
    id,
    from,
    to,
    surface,
    machineId: query.machineId ?? null,
    server: query.server ?? null,
    tool: query.tool ?? null,
    minReports: query.minReports ?? null,
    impact: query.impact ?? null,
    page: query.page ?? 1,
  })
}

interface FleetLimitationSnapshot {
  machineId: string
  machineName: string
  day: string | null
  rows: string | typeof everyplaceLimitations.$inferSelect["rows"] | null
  updatedAt: number | null
  complete: boolean
  reporting?: boolean
}

function buildFleetCounts(
  snapshots: readonly FleetLimitationSnapshot[],
  query: Filters,
  now: number,
) {
  const computers = new Map(snapshots.map(s => [s.machineId, { id: s.machineId, name: s.machineName, reporting: s.reporting ?? s.complete }]))
  const { machineId } = query
  if (machineId && !computers.has(machineId)) throw new HTTPError({ status: 400, message: "Choose a computer with full access to this profile." })
  const selected = machineId ? snapshots.filter(s => s.machineId === machineId) : snapshots
  const { coverage, rows, praise, nextPage } = limitationReport(selected, [], query, machineId ? 1 : computers.size, now)
  return { machines: [...computers.values()], coverage, rows, praise, nextPage }
}

// A left join includes computers that have never shared. An empty snapshot counts as reporting.
export async function fleetCounts(db: Db, id: string, query: Filters, now = Date.now()) {
  const { from, to } = workflowWindow(query.days, now)
  const rawSnapshots = await dayQuery(db, everyplaceLimitations, id, from, to, query.machineId)
  return buildFleetCounts(rawSnapshots.map(s => ({ ...s, complete: s.day !== null })), query, now)
}

export async function deviceLimitationsResponse(
  db: Db,
  authorization: string | null,
  query: Filters,
  ifNoneMatch?: string | null,
  now = Date.now(),
): Promise<FleetLimitationsResponse> {
  const where = await resolveMachineWhere(authorization)
  const { from, to } = workflowWindow(query.days, now)
  const peer = alias(everyplaceMachines, "peer")
  const ld = alias(everyplaceLimitations, "ld")
  const authQuery = () => db.select({
    id: everyplaceMachines.id,
    workspaceId: everyplaceMachines.workspaceId,
    skillsOnly: everyplaceMachines.skillsOnly,
  }).from(everyplaceMachines).where(where)

  if (ifNoneMatch) {
    const [authorized, machines, [meta]] = await batchQueries(db, [
      authQuery,
      () => db.select({
        id: peer.id,
        name: peer.name,
        reporting: sql<boolean>`${exists(
          db.select({ one: sql`1` }).from(ld).where(and(eq(ld.machineId, peer.id), between(ld.day, from, to))),
        )}`.mapWith(Boolean).as("reporting"),
      }).from(everyplaceMachines)
        .innerJoin(peer, and(eq(peer.workspaceId, everyplaceMachines.workspaceId), eq(peer.skillsOnly, false)))
        .where(and(where, eq(everyplaceMachines.skillsOnly, false)))
        .orderBy(asc(peer.id)),
      () => db.select({
        count: sql<number>`count(*)`.mapWith(Number),
        maxUpdatedAt: sql<number>`coalesce(max(${everyplaceLimitations.updatedAt}), 0)`.mapWith(Number),
        sumUpdatedAt: sql<string>`cast(coalesce(sum(${everyplaceLimitations.updatedAt}), 0) as text)`,
        minMachineId: sql<string>`coalesce(min(${everyplaceLimitations.machineId}), '')`,
        maxMachineId: sql<string>`coalesce(max(${everyplaceLimitations.machineId}), '')`,
      }).from(everyplaceMachines)
        .innerJoin(peer, and(eq(peer.workspaceId, everyplaceMachines.workspaceId), eq(peer.skillsOnly, false)))
        .innerJoin(everyplaceLimitations, and(
          eq(everyplaceLimitations.machineId, peer.id),
          between(everyplaceLimitations.day, from, to),
          query.machineId ? eq(peer.id, query.machineId) : undefined,
        ))
        .where(and(where, eq(everyplaceMachines.skillsOnly, false))),
    ] as const)
    if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
    if (authorized[0].skillsOnly) throw new HTTPError({ status: 403, message: SKILLS_ONLY_MESSAGE })
    if (query.machineId && !machines.some(m => m.id === query.machineId))
      throw new HTTPError({ status: 400, message: "Choose a computer with full access to this profile." })
    const scopeKey = limitationsScopeKey(authorized[0].workspaceId, from, to, "device", query)
    const etag = await formatLimitationsEtag(machines, meta, scopeKey)
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
    const rawSnapshots = await dayQuery(db, everyplaceLimitations, authorized[0].workspaceId, from, to, query.machineId)
    const fresh = metaFromLimitationSnapshots(rawSnapshots)
    const body = buildFleetCounts(rawSnapshots.map(s => ({ ...s, complete: s.day !== null })), query, now)
    return { status: 200, etag: await formatLimitationsEtag(fresh.machines, fresh.meta, scopeKey), body }
  }

  const [authorized, rawSnapshots] = await batchQueries(db, [
    authQuery,
    () => db.select({
      machineId: peer.id,
      machineName: peer.name,
      day: everyplaceLimitations.day,
      rows: sql<string | null>`${everyplaceLimitations.rows}`,
      updatedAt: everyplaceLimitations.updatedAt,
      ...(query.machineId && {
        reporting: sql<boolean>`CASE WHEN ${everyplaceLimitations.day} IS NOT NULL THEN 1 ELSE (${exists(
          db.select({ one: sql`1` }).from(ld).where(and(eq(ld.machineId, peer.id), between(ld.day, from, to))),
        )}) END`.mapWith(Boolean).as("reporting"),
      }),
    }).from(everyplaceMachines)
      .innerJoin(peer, and(eq(peer.workspaceId, everyplaceMachines.workspaceId), eq(peer.skillsOnly, false)))
      .leftJoin(everyplaceLimitations, and(
        eq(everyplaceLimitations.machineId, peer.id),
        between(everyplaceLimitations.day, from, to),
        query.machineId ? eq(peer.id, query.machineId) : undefined,
      ))
      .where(and(where, eq(everyplaceMachines.skillsOnly, false))),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (authorized[0].skillsOnly) throw new HTTPError({ status: 403, message: SKILLS_ONLY_MESSAGE })
  const body = buildFleetCounts(rawSnapshots.map(s => ({ ...s, complete: s.day !== null })), query, now)
  const fresh = metaFromLimitationSnapshots(rawSnapshots)
  const scopeKey = limitationsScopeKey(authorized[0].workspaceId, from, to, "device", query)
  return { status: 200, etag: await formatLimitationsEtag(fresh.machines, fresh.meta, scopeKey), body }
}

export async function deviceLimitations(db: Db, authorization: string | null, query: Filters, now = Date.now()) {
  const result = await deviceLimitationsResponse(db, authorization, query, null, now)
  if (result.status !== 200) throw new HTTPError({ status: 500, message: "Unexpected conditional response." })
  return result.body
}

export async function fleetLimitationsResponse(
  db: Db,
  userId: string,
  id: string,
  query: Filters,
  surface: "console" | "oauth",
  ifNoneMatch?: string | null,
  now = Date.now(),
): Promise<FleetLimitationsResponse> {
  const { from, to } = workflowWindow(query.days, now)
  const scopeKey = limitationsScopeKey(id, from, to, surface, query)
  if (ifNoneMatch) {
    const [owned, machines, [meta]] = await batchQueries(db, [
      () => usageAccessQuery(db, userId, id, surface),
      () => fullMachinesQuery(db, id, from, to),
      () => limitationMetaQuery(db, id, from, to, query.machineId),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (query.machineId && !machines.some(m => m.id === query.machineId))
      throw new HTTPError({ status: 400, message: "Choose a computer with full access to this profile." })
    const etag = await formatLimitationsEtag(machines, meta, scopeKey)
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
    const rawSnapshots = await dayQuery(db, everyplaceLimitations, id, from, to, query.machineId)
    const fresh = metaFromLimitationSnapshots(rawSnapshots)
    const body = buildFleetCounts(rawSnapshots.map(s => ({ ...s, complete: s.day !== null })), query, now)
    return { status: 200, etag: await formatLimitationsEtag(fresh.machines, fresh.meta, scopeKey), body }
  }
  const [owned, rawSnapshots] = await batchQueries(db, [
    () => usageAccessQuery(db, userId, id, surface),
    () => dayQuery(db, everyplaceLimitations, id, from, to, query.machineId),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  const body = buildFleetCounts(rawSnapshots.map(s => ({ ...s, complete: s.day !== null })), query, now)
  const fresh = metaFromLimitationSnapshots(rawSnapshots)
  return { status: 200, etag: await formatLimitationsEtag(fresh.machines, fresh.meta, scopeKey), body }
}

export async function fleetLimitations(db: Db, userId: string, id: string, query: Filters, surface: "console" | "oauth", now = Date.now()) {
  const result = await fleetLimitationsResponse(db, userId, id, query, surface, null, now)
  if (result.status !== 200) throw new HTTPError({ status: 500, message: "Unexpected conditional response." })
  return result.body
}

function dayQuery(db: Db, table: typeof everyplaceLimitations, id: string, from: string, to: string, machineId?: string) {
  const ld = alias(table, "ld")
  return db.select({
    machineId: everyplaceMachines.id,
    machineName: everyplaceMachines.name,
    day: table.day,
    rows: sql<string | null>`${table.rows}`,
    updatedAt: table.updatedAt,
    ...(machineId && {
      reporting: sql<boolean>`CASE WHEN ${table.day} IS NOT NULL THEN 1 ELSE (${exists(
        db.select({ one: sql`1` }).from(ld).where(and(eq(ld.machineId, everyplaceMachines.id), between(ld.day, from, to))),
      )}) END`.mapWith(Boolean).as("reporting"),
    }),
  }).from(everyplaceMachines)
    .leftJoin(table, and(
      eq(table.machineId, everyplaceMachines.id),
      between(table.day, from, to),
      machineId ? eq(everyplaceMachines.id, machineId) : undefined,
    ))
    .where(and(eq(everyplaceMachines.workspaceId, id), eq(everyplaceMachines.skillsOnly, false)))
}

export async function workspaceLimitations(db: Db, userId: string, query: InferOutput<typeof LimitationQuery>, now = Date.now()) {
  const { id, includeDetails } = query
  const { from, to } = workflowWindow(query.days, now)
  const directFilter = and(eq(reports.workspaceId, id), between(reports.at, Date.parse(from), now))
  // Without a reported tool, observed workflows only need the day and machine metadata for coverage.
  const hasReports = exists(db.select({ one: sql`1` }).from(everyplaceMachines)
    .innerJoin(everyplaceLimitations, eq(everyplaceLimitations.machineId, everyplaceMachines.id))
    .where(and(
      eq(everyplaceMachines.workspaceId, id), eq(everyplaceMachines.skillsOnly, false),
      between(everyplaceLimitations.day, from, to), sql`length(cast(${everyplaceLimitations.rows} as blob)) > 2`,
    )))
  const hasDirect = exists(db.select({ one: sql`1` }).from(reports).where(directFilter))
  const rows = sql<string | null>`CASE WHEN ${hasReports} OR ${hasDirect} THEN ${everyplaceWorkflows.rows} ELSE '[]' END`
  const [owned, rawSnapshots, rawWorkflows, direct] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, id),
    () => dayQuery(db, everyplaceLimitations, id, from, to),
    () => rawWorkflowDaysQuery(db, id, from, to, rows),
    () => db.select({
      at: reports.at,
      report: includeDetails ? reports.report : sql`json_remove(${reports.report}, '$.summary', '$.details')`.mapWith(reports.report),
    }).from(reports).where(directFilter),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  const snapshots = rawSnapshots.map(s => ({ ...s, complete: s.day !== null }))
  const workflows = rawWorkflows.map(s => ({ ...s, complete: s.day !== null }))
  const expected = new Set(snapshots.map(s => s.machineId)).size
  return limitationReport(snapshots, workflows, query, expected, now, direct.map(({ at, report }) => ({ ...report, at })))
}

export async function reportLimitation(db: Db, userId: string, id: string, report: McpFeedbackReport, now = Date.now()) {
  const cutoff = Date.parse(usageWindow(now).first)
  // Check both grants in the write itself. A failed Drizzle query can include private parameters.
  let stored
  try {
    [, stored] = await batchQueries(db, [
      () => db.delete(reports).where(sql`id IN (SELECT id FROM ${reports} WHERE at < ${cutoff} LIMIT 100)`),
      () => db.all(sql`INSERT INTO ${reports} (workspace_id, at, report)
        SELECT id, ${now}, ${JSON.stringify(report)} FROM ${spaces}
        WHERE id = ${id} AND user_id = ${userId} AND agent_access = 'publish' AND agent_usage_access = 1
        RETURNING id`),
    ] as const)
  } catch {
    throw new HTTPError({ status: 500, message: "Could not save the report." })
  }
  if (!stored.length) throw new HTTPError({ status: 404, message: "Select a profile with publish and usage access." })
  return { stored: true }
}

export async function contributeLimitations(db: Db, userId: string, { id, tool, enabled }: InferOutput<typeof Contribution>) {
  const [owned] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, id),
    () => db.update(reports).set({ contributed: enabled }).where(and(
      eq(reports.workspaceId, id),
      eq(sql`json_extract(${reports.report}, '$.tool_name')`, tool),
      exists(ownWorkspaceQuery(db, userId, id)),
    )),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { tool, enabled }
}

export async function productLimitations(db: Db, query: InferOutput<typeof ProductQuery>, now = Date.now()) {
  const { from, to } = workflowWindow(query.days, now)
  // Aggregate in SQLite so private text and workspace identifiers never enter the product result.
  const counts = await db.all<{ day: string, tool: string, feedback_type: string, reports: number, completed: number, blocked: number }>(sql`
    SELECT date(at / 1000, 'unixepoch') AS day,
           substr(json_extract(report, '$.tool_name'), length('everyplace.') + 1) AS tool,
           json_extract(report, '$.feedback_type') AS feedback_type,
           count(*) AS reports,
           count(*) FILTER (WHERE json_extract(report, '$.task_completed') = 1) AS completed,
           count(*) FILTER (WHERE json_extract(report, '$.task_completed') = 0) AS blocked
    FROM ${reports}
    WHERE contributed = 1 AND at BETWEEN ${Date.parse(from)} AND ${now}
    GROUP BY day, tool, feedback_type`)
  const snapshots = counts.map(({ day, ...row }) => ({ day, complete: true, rows: [{ server: "everyplace", ...row }] }))
  const { rows, praise, nextPage } = limitationReport(snapshots, [], query, 0, now)
  return { from, to, rows, praise, nextPage }
}

export async function clearLimitations(db: Db, userId: string, id: string) {
  const [owned] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, id),
    () => db.delete(reports).where(and(eq(reports.workspaceId, id), exists(ownWorkspaceQuery(db, userId, id)))),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { cleared: true }
}
