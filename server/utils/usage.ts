import { and, asc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import type { ModelUsageSummary, PluginUsageSummary, SkillUsageSummary, UsageRow } from "../../shared/usage-view.ts"
import { everyplaceMachines, everyplaceUsage, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import type { UsageBody, UsageQuery } from "./everyplace-schemas.ts"
import { batchQueries, etagMatches, ownWorkspaceQuery, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { sha256 } from "./tokens.ts"

const USAGE_DAYS = 90
const DAY_MS = 86_400_000
const CLOCK_SKEW_MS = 5 * 60_000
const CLEANUP_BATCH = 100

export const USAGE_CACHE_CONTROL = "private, no-cache"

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

interface UsageMeta {
  count: number
  maxUpdatedAt: number
  sumUpdatedAt: string
  minMachineId: string
  maxMachineId: string
}

function compareSnapshots(a: { day: string; machineId: string }, b: { day: string; machineId: string }) {
  return a.day < b.day ? -1 : a.day > b.day ? 1 : a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0
}

function usageWhere(workspaceId: string, first: string, today: string, machineId?: string) {
  return and(
    eq(everyplaceMachines.workspaceId, workspaceId),
    gte(everyplaceUsage.day, first),
    lte(everyplaceUsage.day, today),
    machineId ? eq(everyplaceUsage.machineId, machineId) : undefined,
  )
}

function snapshots(db: Db, workspaceId: string, first: string, today: string) {
  return db.select({
    machineId: everyplaceUsage.machineId,
    day: everyplaceUsage.day,
    updatedAt: everyplaceUsage.updatedAt,
    rows: everyplaceUsage.rows,
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .where(usageWhere(workspaceId, first, today))
}

function rawSnapshots(db: Db, workspaceId: string, first: string, today: string) {
  return db.select({
    machineId: everyplaceUsage.machineId,
    day: everyplaceUsage.day,
    updatedAt: everyplaceUsage.updatedAt,
    rows: sql<string>`${everyplaceUsage.rows}`,
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .where(usageWhere(workspaceId, first, today))
}

function usageMetaQuery(db: Db, workspaceId: string, first: string, today: string, machineId?: string) {
  return db.select({
    count: sql<number>`count(*)`.mapWith(Number),
    maxUpdatedAt: sql<number>`coalesce(max(${everyplaceUsage.updatedAt}), 0)`.mapWith(Number),
    sumUpdatedAt: sql<string>`cast(coalesce(sum(${everyplaceUsage.updatedAt}), 0) as text)`,
    minMachineId: sql<string>`coalesce(min(${everyplaceUsage.machineId}), '')`,
    maxMachineId: sql<string>`coalesce(max(${everyplaceUsage.machineId}), '')`,
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .where(usageWhere(workspaceId, first, today, machineId))
}

function metaFromSnapshots(days: readonly { machineId: string; updatedAt: number }[]): UsageMeta {
  let maxUpdatedAt = 0
  let sumUpdatedAt = 0n
  let minMachineId = ""
  let maxMachineId = ""
  for (const d of days) {
    if (d.updatedAt > maxUpdatedAt) maxUpdatedAt = d.updatedAt
    sumUpdatedAt += BigInt(d.updatedAt)
    if (!minMachineId || d.machineId < minMachineId) minMachineId = d.machineId
    if (!maxMachineId || d.machineId > maxMachineId) maxMachineId = d.machineId
  }
  return { count: days.length, maxUpdatedAt, sumUpdatedAt: sumUpdatedAt.toString(), minMachineId, maxMachineId }
}

async function formatUsageEtag(meta: UsageMeta | undefined, scopeKey: string) {
  const m = meta ?? { count: 0, maxUpdatedAt: 0, sumUpdatedAt: "0", minMachineId: "", maxMachineId: "" }
  const digest = await sha256(`${scopeKey}\0${m.count}\0${m.maxUpdatedAt}\0${m.sumUpdatedAt}\0${m.minMachineId}\0${m.maxMachineId}`)
  return `W/"${digest}"`
}

function skillSummaryQuery(db: Db, workspaceId: string, first: string, today: string, machineId?: string) {
  const bucket = sql<string>`case when json_extract(j.value, '$.kind') = 'skill' then 'skill' when json_extract(j.value, '$.kind') = 'model' then 'model' else 'other' end`
  const name = sql<string>`case when json_extract(j.value, '$.kind') = 'skill' then json_extract(j.value, '$.name') else '' end`
  return db.select({
    bucket,
    name,
    calls: sql<number>`coalesce(sum(cast(json_extract(j.value, '$.calls') as integer)), 0)`.mapWith(Number),
    errors: sql<number>`coalesce(sum(cast(json_extract(j.value, '$.errors') as integer)), 0)`.mapWith(Number),
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .innerJoin(sql`json_each(${everyplaceUsage.rows}) as j`, sql`1 = 1`)
    .where(usageWhere(workspaceId, first, today, machineId))
    .groupBy(bucket, name)
}

function formatSkillSummary(rows: readonly { bucket: string; name: string; calls: number; errors: number }[]): SkillUsageSummary {
  let hasRows = false
  let hasNonModel = false
  const skills: SkillUsageSummary["skills"] = []
  for (const row of rows) {
    hasRows = true
    if (row.bucket !== "model") hasNonModel = true
    if (row.bucket === "skill") skills.push({ name: row.name, calls: row.calls, errors: row.errors })
  }
  skills.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  return { empty: !hasNonModel, hasRows, skills }
}

function modelSummaryQuery(db: Db, workspaceId: string, first: string, today: string) {
  const name = sql<string>`json_extract(j.value, '$.name')`
  return db.selectDistinct({ name })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .innerJoin(sql`json_each(${everyplaceUsage.rows}) as j`, sql`1 = 1`)
    .where(and(
      usageWhere(workspaceId, first, today),
      sql`json_extract(j.value, '$.kind') = 'model'`,
    ))
    .orderBy(asc(name))
}

function pluginSummaryQuery(db: Db, workspaceId: string, first: string, today: string, kind: "skill" | "mcp", names: readonly string[]) {
  const target = kind === "skill" ? sql`json_extract(j.value, '$.name')` : sql`json_extract(j.value, '$.server')`
  return db.select({
    day: everyplaceUsage.day,
    calls: sql<number>`coalesce(sum(cast(json_extract(j.value, '$.calls') as integer)), 0)`.mapWith(Number),
    errors: sql<number>`coalesce(sum(cast(json_extract(j.value, '$.errors') as integer)), 0)`.mapWith(Number),
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .innerJoin(sql`json_each(${everyplaceUsage.rows}) as j`, sql`1 = 1`)
    .where(and(
      usageWhere(workspaceId, first, today),
      sql`json_extract(j.value, '$.kind') = ${kind}`,
      inArray(target, names),
    ))
    .groupBy(everyplaceUsage.day)
    .orderBy(asc(everyplaceUsage.day))
}

function stitchSnapshots(days: { machineId: string; day: string; rows: string }[]) {
  days.sort(compareSnapshots)
  return `{"snapshots":[${days.map(d => `{"machineId":${JSON.stringify(d.machineId)},"day":${JSON.stringify(d.day)},"rows":${d.rows}}`).join(",")}]}`
}

function flattenSnapshots(days: { machineId: string; day: string; rows: InferOutput<typeof UsageBody>["rows"] }[]) {
  days.sort(compareSnapshots)
  return days.flatMap((d) => d.rows.map((row) => ({ ...row, day: d.day, machineId: d.machineId })))
}

export async function workspaceUsage(db: Db, userId: string, workspaceId: string, now = Date.now(), range = USAGE_DAYS) {
  const { first, today } = usageWindow(now, range)
  const [owned, days] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => snapshots(db, workspaceId, first, today),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { rows: flattenSnapshots(days) }
}

export interface WorkspaceUsageRequest {
  days?: 7 | 30 | 90
  format?: "snapshots"
  summary?: "skills" | "models" | "plugin"
  machineId?: string
  kind?: "skill" | "mcp"
  names?: readonly string[]
}

export type WorkspaceUsageResponse =
  | { status: 304; etag: string; logRows: 0 }
  | { status: 200; etag: string; rawJson: string; logRows: number }
  | { status: 200; etag: string; body: { rows: UsageRow[] } | SkillUsageSummary | ModelUsageSummary | PluginUsageSummary; logRows: number }

export async function workspaceUsageResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  request: WorkspaceUsageRequest = {},
  ifNoneMatch?: string | null,
  now = Date.now(),
): Promise<WorkspaceUsageResponse> {
  const range = request.days ?? USAGE_DAYS
  const { first, today } = usageWindow(now, range)
  const mode = request.summary ?? request.format ?? "full"
  const names = request.names ? [...new Set(request.names)].sort() : undefined
  const scopeKey = JSON.stringify({
    workspaceId,
    first,
    today,
    mode,
    machineId: request.machineId ?? null,
    kind: request.kind ?? null,
    names: names ?? null,
  })

  if (ifNoneMatch) {
    const [owned, [meta]] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => usageMetaQuery(db, workspaceId, first, today, request.machineId),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    const etag = await formatUsageEtag(meta, scopeKey)
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag, logRows: 0 }

    if (mode === "skills") {
      const summary = formatSkillSummary(await skillSummaryQuery(db, workspaceId, first, today, request.machineId))
      return { status: 200, etag, body: summary, logRows: summary.skills.length }
    }
    if (mode === "models") {
      const models = (await modelSummaryQuery(db, workspaceId, first, today)).map(row => row.name)
      return { status: 200, etag, body: { models }, logRows: models.length }
    }
    if (mode === "plugin") {
      const days = names?.length ? await pluginSummaryQuery(db, workspaceId, first, today, request.kind!, names) : []
      return { status: 200, etag, body: { days }, logRows: days.length }
    }
    if (mode === "snapshots") {
      const days = await rawSnapshots(db, workspaceId, first, today)
      const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
      return { status: 200, etag: freshEtag, rawJson: stitchSnapshots(days), logRows: days.length }
    }
    const days = await snapshots(db, workspaceId, first, today)
    const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
    const rows = flattenSnapshots(days)
    return { status: 200, etag: freshEtag, body: { rows }, logRows: rows.length }
  }

  if (mode === "skills") {
    const [owned, [meta], rows] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => usageMetaQuery(db, workspaceId, first, today, request.machineId),
      () => skillSummaryQuery(db, workspaceId, first, today, request.machineId),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    const summary = formatSkillSummary(rows)
    return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: summary, logRows: summary.skills.length }
  }
  if (mode === "models") {
    const [owned, [meta], rows] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => usageMetaQuery(db, workspaceId, first, today),
      () => modelSummaryQuery(db, workspaceId, first, today),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    const models = rows.map(row => row.name)
    return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: { models }, logRows: models.length }
  }
  if (mode === "plugin") {
    if (!names?.length) {
      const [owned, [meta]] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => usageMetaQuery(db, workspaceId, first, today),
      ] as const)
      if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
      return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: { days: [] }, logRows: 0 }
    }
    const [owned, [meta], days] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => usageMetaQuery(db, workspaceId, first, today),
      () => pluginSummaryQuery(db, workspaceId, first, today, request.kind!, names),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: { days }, logRows: days.length }
  }
  if (mode === "snapshots") {
    const [owned, days] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => rawSnapshots(db, workspaceId, first, today),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), rawJson: stitchSnapshots(days), logRows: days.length }
  }
  const [owned, days] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => snapshots(db, workspaceId, first, today),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  const rows = flattenSnapshots(days)
  return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: { rows }, logRows: rows.length }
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

function usagePageQuery(db: Db, { id, machineId, day, page }: Query, now: number) {
  const offset = (page ?? 1) - 1
  const pageKeys = db.select({
    machineId: everyplaceUsage.machineId,
    day: everyplaceUsage.day,
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .where(and(
      eq(everyplaceMachines.workspaceId, id),
      gte(everyplaceUsage.day, usageWindow(now, 30).first),
      machineId ? eq(everyplaceUsage.machineId, machineId) : undefined,
      day ? eq(everyplaceUsage.day, day) : undefined,
    ))
    .orderBy(asc(everyplaceUsage.day), asc(everyplaceUsage.machineId))
    .limit(2)
    .offset(offset)
    .as("page_keys")

  return db.select({
    machineId: pageKeys.machineId,
    day: pageKeys.day,
    rows: everyplaceUsage.rows,
  })
    .from(pageKeys)
    .innerJoin(everyplaceUsage, and(
      eq(everyplaceUsage.machineId, pageKeys.machineId),
      eq(everyplaceUsage.day, pageKeys.day),
    ))
    .orderBy(asc(pageKeys.day), asc(pageKeys.machineId))
}

export async function usagePageForWorkspace(db: Db, query: Query, now = Date.now()) {
  const page = query.page ?? 1
  const [snapshot, next] = await usagePageQuery(db, query, now)
  return { snapshot: snapshot ?? null, nextPage: next ? page + 1 : null }
}

// Each snapshot is bounded to 256 groups. Console and the OAuth connector have separate grants.
export async function usagePage(db: Db, userId: string, query: Query, surface: "console" | "oauth", now = Date.now()) {
  const page = query.page ?? 1
  const [owned, [snapshot, next]] = await batchQueries(db, [
    () => usageAccessQuery(db, userId, query.id, surface),
    () => usagePageQuery(db, query, now),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return { snapshot: snapshot ?? null, nextPage: next ? page + 1 : null }
}
