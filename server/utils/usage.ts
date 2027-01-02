import { and, asc, eq, gte, inArray, lte, ne, sql, type SQL } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import type { ModelUsageSummary, PluginUsageSummary, SkillUsageSummary, UsageRow } from "../../shared/usage-view.ts"
import { everyplaceMachines, everyplaceUsage, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { REMOVED_COMPUTER_MESSAGE, resolveMachineWhere, validateForDevice, type MachineAuth } from "./device-inline.ts"
import type { UsageBody, UsageQuery } from "./everyplace-schemas.ts"
import { batchQueries, etagMatches, ownWorkspaceQuery, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { sha256 } from "./tokens.ts"

const USAGE_DAYS = 90
const FAST_SUMMARY_MAX_ROWS = 300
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

export async function saveUsageFromToken(db: Db, auth: MachineAuth, body: InferOutput<typeof UsageBody>, now = Date.now()) {
  const where = await resolveMachineWhere(auth)
  const first = await validateForDevice(db, where, () => checkUsageDates([body.day], body.updatedAt, now))
  const [authorized, stored] = await batchQueries(db, [
    () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(where),
    () => db.all<{ day: string }>(sql`
      INSERT INTO ${everyplaceUsage} (machine_id, day, updated_at, rows)
      SELECT ${everyplaceMachines.id}, ${body.day}, ${body.updatedAt}, ${JSON.stringify(body.rows)}
      FROM ${everyplaceMachines}
      WHERE ${where}
      ON CONFLICT (machine_id, day) DO UPDATE SET updated_at = excluded.updated_at, rows = excluded.rows
      WHERE excluded.updated_at > ${everyplaceUsage.updatedAt}
      RETURNING day
    `),
    () => db.delete(everyplaceUsage)
      .where(sql`EXISTS (SELECT 1 FROM ${everyplaceMachines} WHERE ${where}) AND rowid IN (SELECT rowid FROM ${everyplaceUsage} WHERE ${everyplaceUsage.day} < ${first} LIMIT ${CLEANUP_BATCH})`),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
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

function usageWhere(workspaceId: string, first: string, today: string, machineId?: string, gate?: SQL) {
  return and(
    eq(everyplaceMachines.workspaceId, workspaceId),
    gte(everyplaceUsage.day, first),
    lte(everyplaceUsage.day, today),
    machineId ? eq(everyplaceUsage.machineId, machineId) : undefined,
    gate,
  )
}

function usageRowCountExpr(workspaceId: string, first: string, today: string) {
  return sql`(SELECT count(*) FROM (SELECT 1 FROM ${everyplaceUsage} u INNER JOIN ${everyplaceMachines} m ON m.id = u.machine_id WHERE m.workspace_id = ${workspaceId} AND u.day >= ${first} AND u.day <= ${today} LIMIT ${FAST_SUMMARY_MAX_ROWS + 1}))`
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

function rawSnapshots(db: Db, workspaceId: string, first: string, today: string, machineId?: string, gate?: SQL) {
  return db.select({
    machineId: everyplaceUsage.machineId,
    day: everyplaceUsage.day,
    updatedAt: everyplaceUsage.updatedAt,
    rows: sql<string>`${everyplaceUsage.rows}`,
  })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .where(usageWhere(workspaceId, first, today, machineId, gate))
}

function ownedUsageMetaQuery(db: Db, userId: string, workspaceId: string, first: string, today: string, fallbackGate: SQL) {
  return db.select({
    id: everyplaceWorkspaces.id,
    count: sql<number>`count(${everyplaceUsage.day})`.mapWith(Number),
    maxUpdatedAt: sql<number>`coalesce(max(${everyplaceUsage.updatedAt}), 0)`.mapWith(Number),
    sumUpdatedAt: sql<string>`cast(coalesce(sum(${everyplaceUsage.updatedAt}), 0) as text)`,
    minMachineId: sql<string>`coalesce(min(${everyplaceUsage.machineId}), '')`,
    maxMachineId: sql<string>`coalesce(max(${everyplaceUsage.machineId}), '')`,
  })
    .from(everyplaceWorkspaces)
    .leftJoin(everyplaceMachines, and(eq(everyplaceMachines.workspaceId, everyplaceWorkspaces.id), fallbackGate))
    .leftJoin(everyplaceUsage, and(
      eq(everyplaceUsage.machineId, everyplaceMachines.id),
      gte(everyplaceUsage.day, first),
      lte(everyplaceUsage.day, today),
    ))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    .groupBy(everyplaceWorkspaces.id)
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

function skillSummaryQuery(db: Db, workspaceId: string, first: string, today: string, machineId?: string, gate?: SQL) {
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
    .where(usageWhere(workspaceId, first, today, machineId, gate))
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

function modelSummaryQuery(db: Db, workspaceId: string, first: string, today: string, gate?: SQL) {
  const name = sql<string>`json_extract(j.value, '$.name')`
  return db.selectDistinct({ name })
    .from(everyplaceUsage)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, everyplaceUsage.machineId))
    .innerJoin(sql`json_each(${everyplaceUsage.rows}) as j`, sql`1 = 1`)
    .where(and(
      usageWhere(workspaceId, first, today, undefined, gate),
      sql`json_extract(j.value, '$.kind') = 'model'`,
    ))
    .orderBy(asc(name))
}

function pluginSummaryQuery(db: Db, workspaceId: string, first: string, today: string, kind: "skill" | "mcp", names: readonly string[], gate?: SQL) {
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
      usageWhere(workspaceId, first, today, undefined, gate),
      sql`json_extract(j.value, '$.kind') = ${kind}`,
      inArray(target, names),
    ))
    .groupBy(everyplaceUsage.day)
    .orderBy(asc(everyplaceUsage.day))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function toInt(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : 0
}

function isCompactJsonArray(s: string): boolean {
  const len = s.length
  if (len < 2 || s.charCodeAt(0) !== 91 || s.charCodeAt(len - 1) !== 93) return false
  return s.indexOf("\\") === -1
    && s.indexOf(" ") === -1
    && s.indexOf("\n") === -1
    && s.indexOf("\r") === -1
    && s.indexOf("\t") === -1
}

function findFlatObject(s: string, pos: number, needleLen: number, bounds: [number, number]): boolean {
  const prev = s.charCodeAt(pos - 1)
  const afterNeedle = s.charCodeAt(pos + needleLen)
  if ((prev !== 44 && prev !== 123) || (afterNeedle !== 44 && afterNeedle !== 125)) return false
  const start = s.lastIndexOf("{", pos)
  if (start === -1 || (start !== 1 && (start < 2 || s.charCodeAt(start - 1) !== 44 || s.charCodeAt(start - 2) !== 125))) return false
  const end = s.indexOf("}", pos)
  if (end === -1) return false
  const nested = s.indexOf("{", start + 1)
  if (nested !== -1 && nested < end) return false
  const after = s.charCodeAt(end + 1)
  if (after === 93) {
    if (end + 1 !== s.length - 1) return false
  } else if (after !== 44 || s.charCodeAt(end + 2) !== 123) {
    return false
  }
  bounds[0] = start
  bounds[1] = end
  return true
}

function readJsonStringField(s: string, key: string, start: number, end: number): string | null {
  const k = s.indexOf(key, start)
  if (k === -1 || k >= end) return null
  const prev = s.charCodeAt(k - 1)
  if (prev !== 44 && prev !== 123) return null
  const q1 = k + key.length
  const q2 = s.indexOf('"', q1)
  if (q2 === -1 || q2 >= end) return null
  const after = s.charCodeAt(q2 + 1)
  if (after !== 44 && after !== 125) return null
  return s.slice(q1, q2)
}

function readJsonIntField(s: string, key: string, start: number, end: number): number {
  const k = s.indexOf(key, start)
  if (k === -1 || k >= end) return -1
  const prev = s.charCodeAt(k - 1)
  if (prev !== 44 && prev !== 123) return -1
  let i = k + key.length
  if (i >= end) return -1
  let n = 0
  let digits = 0
  while (i < end) {
    const c = s.charCodeAt(i) - 48
    if (c < 0 || c > 9) break
    n = n * 10 + c
    digits++
    i++
  }
  if (digits === 0) return -1
  const after = s.charCodeAt(i)
  if (after !== 44 && after !== 125) return -1
  return n
}

function tryScanSkillSnapshot(
  s: string,
  bounds: [number, number],
  outNames: string[],
  outCalls: number[],
  outErrors: number[],
): boolean {
  outNames.length = 0
  outCalls.length = 0
  outErrors.length = 0
  const needle = '"kind":"skill"'
  let pos = 0
  while ((pos = s.indexOf(needle, pos)) !== -1) {
    if (!findFlatObject(s, pos, needle.length, bounds)) return false
    const start = bounds[0]
    const end = bounds[1]
    const name = readJsonStringField(s, '"name":"', start, end)
    if (name === null) return false
    const calls = readJsonIntField(s, '"calls":', start, end)
    if (calls === -1) return false
    const errors = readJsonIntField(s, '"errors":', start, end)
    if (errors === -1) return false
    outNames.push(name)
    outCalls.push(calls)
    outErrors.push(errors)
    pos = end + 1
  }
  return true
}

export function scanSkillSummary(days: readonly { rows: string }[]): SkillUsageSummary {
  let hasRows = false
  let hasNonModel = false
  const map = new Map<string, { calls: number; errors: number }>()
  const bounds: [number, number] = [0, 0]
  const snapNames: string[] = []
  const snapCalls: number[] = []
  const snapErrors: number[] = []
  for (let i = 0; i < days.length; i++) {
    const s = days[i]!.rows
    if (s === "[]") continue
    if (isCompactJsonArray(s)) {
      const sawKnownNonModel = hasNonModel
        || s.indexOf('"kind":"skill"') !== -1
        || s.indexOf('"kind":"mcp"') !== -1
        || s.indexOf('"kind":"tool"') !== -1
        || s.indexOf('"kind":"session"') !== -1
      if (sawKnownNonModel && tryScanSkillSnapshot(s, bounds, snapNames, snapCalls, snapErrors)) {
        hasRows = true
        hasNonModel = true
        for (let j = 0; j < snapNames.length; j++) {
          const name = snapNames[j]!
          let cur = map.get(name)
          if (!cur) {
            cur = { calls: 0, errors: 0 }
            map.set(name, cur)
          }
          cur.calls += snapCalls[j]!
          cur.errors += snapErrors[j]!
        }
        continue
      }
    }
    const parsed: unknown = JSON.parse(s)
    if (!Array.isArray(parsed)) continue
    for (let j = 0; j < parsed.length; j++) {
      const row = parsed[j]
      hasRows = true
      if (!isRecord(row)) {
        hasNonModel = true
        continue
      }
      if (row.kind !== "model") hasNonModel = true
      if (row.kind === "skill") {
        const name = typeof row.name === "string" ? row.name : ""
        let cur = map.get(name)
        if (!cur) {
          cur = { calls: 0, errors: 0 }
          map.set(name, cur)
        }
        cur.calls += toInt(row.calls)
        cur.errors += toInt(row.errors)
      }
    }
  }
  const skills = Array.from(map, ([name, v]) => ({ name, calls: v.calls, errors: v.errors }))
  skills.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  return { empty: !hasNonModel, hasRows, skills }
}

export function scanPluginSummary(
  days: readonly { day: string; rows: string }[],
  kind: "skill" | "mcp",
  names: readonly string[],
): PluginUsageSummary["days"] {
  if (!names.length) return []
  const nameSet = new Set(names)
  const needle = kind === "skill" ? '"kind":"skill"' : '"kind":"mcp"'
  const field = kind === "skill" ? '"name":"' : '"server":"'
  const byDay = new Map<string, { calls: number; errors: number }>()
  const bounds: [number, number] = [0, 0]
  for (let i = 0; i < days.length; i++) {
    const entry = days[i]!
    const s = entry.rows
    if (s === "[]") continue
    if (isCompactJsonArray(s)) {
      let matched = false
      let dayCalls = 0
      let dayErrors = 0
      let ok = true
      let pos = 0
      while ((pos = s.indexOf(needle, pos)) !== -1) {
        if (!findFlatObject(s, pos, needle.length, bounds)) {
          ok = false
          break
        }
        const start = bounds[0]
        const end = bounds[1]
        const key = readJsonStringField(s, field, start, end)
        if (key === null) {
          ok = false
          break
        }
        if (nameSet.has(key)) {
          const calls = readJsonIntField(s, '"calls":', start, end)
          const errors = readJsonIntField(s, '"errors":', start, end)
          if (calls === -1 || errors === -1) {
            ok = false
            break
          }
          matched = true
          dayCalls += calls
          dayErrors += errors
        }
        pos = end + 1
      }
      if (ok) {
        if (matched) {
          let cur = byDay.get(entry.day)
          if (!cur) {
            cur = { calls: 0, errors: 0 }
            byDay.set(entry.day, cur)
          }
          cur.calls += dayCalls
          cur.errors += dayErrors
        }
        continue
      }
    }
    const parsed: unknown = JSON.parse(s)
    if (!Array.isArray(parsed)) continue
    for (let j = 0; j < parsed.length; j++) {
      const row = parsed[j]
      if (!isRecord(row) || row.kind !== kind) continue
      const key = kind === "skill" ? row.name : row.server
      if (typeof key !== "string" || !nameSet.has(key)) continue
      let cur = byDay.get(entry.day)
      if (!cur) {
        cur = { calls: 0, errors: 0 }
        byDay.set(entry.day, cur)
      }
      cur.calls += toInt(row.calls)
      cur.errors += toInt(row.errors)
    }
  }
  return Array.from(byDay, ([day, v]) => ({ day, calls: v.calls, errors: v.errors }))
    .sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0)
}

function tryScanModelSnapshot(s: string, outNames: string[]): boolean {
  outNames.length = 0
  const needle = '"kind":"model"'
  let pos = s.indexOf(needle)
  if (pos === -1) return true
  if (s.indexOf("[", 1) !== -1) return false
  const len = s.length
  while (pos !== -1) {
    const prev = s.charCodeAt(pos - 1)
    const afterNeedle = s.charCodeAt(pos + needle.length)
    if ((prev !== 44 && prev !== 123) || (afterNeedle !== 44 && afterNeedle !== 125)) return false
    let start = -1
    let depth = 0
    let inString = false
    for (let i = pos - 1; i >= 1; i--) {
      const ch = s.charCodeAt(i)
      if (ch === 34) {
        inString = !inString
      } else if (!inString) {
        if (ch === 125) depth++
        else if (ch === 123) {
          if (depth === 0) {
            start = i
            break
          }
          depth--
        }
      }
    }
    if (start === -1 || inString) return false
    if (start !== 1 && (start < 2 || s.charCodeAt(start - 1) !== 44 || s.charCodeAt(start - 2) !== 125)) return false

    let end = -1
    let name: string | null = null
    depth = 0
    let i = start + 1
    while (i < len) {
      const ch = s.charCodeAt(i)
      if (ch === 34) {
        if (depth === 0 && name === null && s.startsWith('"name":"', i)) {
          const beforeKey = s.charCodeAt(i - 1)
          if (beforeKey === 44 || beforeKey === 123) {
            const q1 = i + 8
            const q2 = s.indexOf('"', q1)
            if (q2 === -1) return false
            const afterVal = s.charCodeAt(q2 + 1)
            if (afterVal !== 44 && afterVal !== 125) return false
            name = s.slice(q1, q2)
            i = q2 + 1
            continue
          }
        }
        const close = s.indexOf('"', i + 1)
        if (close === -1) return false
        i = close + 1
        continue
      }
      if (ch === 123) {
        depth++
      } else if (ch === 125) {
        if (depth === 0) {
          end = i
          break
        }
        depth--
      }
      i++
    }
    if (end === -1 || name === null) return false
    const after = s.charCodeAt(end + 1)
    if (after === 93) {
      if (end + 1 !== len - 1) return false
    } else if (after !== 44 || s.charCodeAt(end + 2) !== 123) {
      return false
    }
    outNames.push(name)
    pos = s.indexOf(needle, end + 1)
  }
  return true
}

export function scanModelSummary(days: readonly { rows: string }[]): string[] {
  const models = new Set<string>()
  const snapNames: string[] = []
  for (let i = 0; i < days.length; i++) {
    const s = days[i]!.rows
    if (s === "[]") continue
    if (isCompactJsonArray(s) && tryScanModelSnapshot(s, snapNames)) {
      for (let j = 0; j < snapNames.length; j++) models.add(snapNames[j]!)
      continue
    }
    const parsed: unknown = JSON.parse(s)
    if (!Array.isArray(parsed)) continue
    for (let j = 0; j < parsed.length; j++) {
      const row = parsed[j]
      if (!isRecord(row) || row.kind !== "model") continue
      if (typeof row.name === "string") models.add(row.name)
    }
  }
  return Array.from(models).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const ROW_START = '{"kind":"'
const ROW_BREAK = "},{"

/**
 * One day's session and model rows, cut from the stored JSON without parsing it. A day with neither keeps
 * its first row, so it still counts as reported. JSON of any other shape comes back whole.
 */
export function agentRows(s: string): string {
  // Without escapes or inner arrays, a "},{" followed by a "kind" key can only separate two rows.
  if (s === "[]" || !isCompactJsonArray(s) || s.indexOf("[", 1) !== -1) return s
  const rowEnd = (from: number) => {
    const cut = s.indexOf(ROW_BREAK, from)
    if (cut === -1) return s.charCodeAt(s.length - 2) === 125 ? s.length - 1 : -1
    return s.startsWith(ROW_START, cut + 2) ? cut + 1 : -1
  }
  const kept: string[] = []
  for (const { index } of s.matchAll(/"kind":"(?:session|model)"/g)) {
    const start = index - 1
    if (s.charCodeAt(start) !== 123 || (start !== 1 && !s.startsWith("},", start - 2))) return s
    const end = rowEnd(index)
    if (end === -1) return s
    kept.push(s.slice(start, end))
  }
  if (!kept.length) {
    const end = s.startsWith(ROW_START, 1) ? rowEnd(1) : -1
    if (end === -1) return s
    kept.push(s.slice(1, end))
  }
  return `[${kept.join(",")}]`
}

function stitchSnapshots(days: { machineId: string; day: string; rows: string }[], format: "snapshots" | "agents") {
  days.sort(compareSnapshots)
  return `{"snapshots":[${days.map(d => `{"machineId":${JSON.stringify(d.machineId)},"day":${JSON.stringify(d.day)},"rows":${format === "agents" ? agentRows(d.rows) : d.rows}}`).join(",")}]}`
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
  format?: "snapshots" | "agents"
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

    const useFastOnMiss = range <= 30 || (meta?.count ?? 0) <= FAST_SUMMARY_MAX_ROWS

    if (mode === "skills") {
      if (useFastOnMiss) {
        const days = await rawSnapshots(db, workspaceId, first, today, request.machineId)
        const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
        const summary = scanSkillSummary(days)
        return { status: 200, etag: freshEtag, body: summary, logRows: summary.skills.length }
      }
      const summary = formatSkillSummary(await skillSummaryQuery(db, workspaceId, first, today, request.machineId))
      return { status: 200, etag, body: summary, logRows: summary.skills.length }
    }
    if (mode === "models") {
      if (useFastOnMiss) {
        const days = await rawSnapshots(db, workspaceId, first, today)
        const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
        const models = scanModelSummary(days)
        return { status: 200, etag: freshEtag, body: { models }, logRows: models.length }
      }
      const models = (await modelSummaryQuery(db, workspaceId, first, today)).map(row => row.name)
      return { status: 200, etag, body: { models }, logRows: models.length }
    }
    if (mode === "plugin") {
      if (!names?.length) return { status: 200, etag, body: { days: [] }, logRows: 0 }
      if (useFastOnMiss) {
        const days = await rawSnapshots(db, workspaceId, first, today)
        const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
        const resultDays = scanPluginSummary(days, request.kind!, names)
        return { status: 200, etag: freshEtag, body: { days: resultDays }, logRows: resultDays.length }
      }
      const days = await pluginSummaryQuery(db, workspaceId, first, today, request.kind!, names)
      return { status: 200, etag, body: { days }, logRows: days.length }
    }
    if (mode === "snapshots" || mode === "agents") {
      const days = await rawSnapshots(db, workspaceId, first, today)
      const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
      return { status: 200, etag: freshEtag, rawJson: stitchSnapshots(days, mode), logRows: days.length }
    }
    const days = await snapshots(db, workspaceId, first, today)
    const freshEtag = await formatUsageEtag(metaFromSnapshots(days), scopeKey)
    const rows = flattenSnapshots(days)
    return { status: 200, etag: freshEtag, body: { rows }, logRows: rows.length }
  }

  const countGate = range > 30 ? usageRowCountExpr(workspaceId, first, today) : undefined
  const fastGate = countGate ? sql`${countGate} <= ${FAST_SUMMARY_MAX_ROWS}` : undefined
  const fallbackGate = countGate ? sql`${countGate} > ${FAST_SUMMARY_MAX_ROWS}` : undefined

  if (mode === "skills") {
    if (range <= 30 || request.machineId !== undefined) {
      const [owned, days] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => rawSnapshots(db, workspaceId, first, today, request.machineId),
      ] as const)
      if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
      const summary = scanSkillSummary(days)
      return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: summary, logRows: summary.skills.length }
    }
    const [[meta], days, rows] = await batchQueries(db, [
      () => ownedUsageMetaQuery(db, userId, workspaceId, first, today, fallbackGate!),
      () => rawSnapshots(db, workspaceId, first, today, undefined, fastGate),
      () => skillSummaryQuery(db, workspaceId, first, today, undefined, fallbackGate),
    ] as const)
    if (!meta) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (meta.count > FAST_SUMMARY_MAX_ROWS) {
      const summary = formatSkillSummary(rows)
      return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: summary, logRows: summary.skills.length }
    }
    const summary = scanSkillSummary(days)
    return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: summary, logRows: summary.skills.length }
  }
  if (mode === "models") {
    if (range <= 30) {
      const [owned, days] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => rawSnapshots(db, workspaceId, first, today),
      ] as const)
      if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
      const models = scanModelSummary(days)
      return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: { models }, logRows: models.length }
    }
    const [[meta], days, rows] = await batchQueries(db, [
      () => ownedUsageMetaQuery(db, userId, workspaceId, first, today, fallbackGate!),
      () => rawSnapshots(db, workspaceId, first, today, undefined, fastGate),
      () => modelSummaryQuery(db, workspaceId, first, today, fallbackGate),
    ] as const)
    if (!meta) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (meta.count > FAST_SUMMARY_MAX_ROWS) {
      const models = rows.map(row => row.name)
      return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: { models }, logRows: models.length }
    }
    const models = scanModelSummary(days)
    return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: { models }, logRows: models.length }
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
    if (range <= 30) {
      const [owned, days] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => rawSnapshots(db, workspaceId, first, today),
      ] as const)
      if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
      const resultDays = scanPluginSummary(days, request.kind!, names)
      return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: { days: resultDays }, logRows: resultDays.length }
    }
    const [[meta], days, sqlDays] = await batchQueries(db, [
      () => ownedUsageMetaQuery(db, userId, workspaceId, first, today, fallbackGate!),
      () => rawSnapshots(db, workspaceId, first, today, undefined, fastGate),
      () => pluginSummaryQuery(db, workspaceId, first, today, request.kind!, names, fallbackGate),
    ] as const)
    if (!meta) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (meta.count > FAST_SUMMARY_MAX_ROWS) {
      return { status: 200, etag: await formatUsageEtag(meta, scopeKey), body: { days: sqlDays }, logRows: sqlDays.length }
    }
    const resultDays = scanPluginSummary(days, request.kind!, names)
    return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), body: { days: resultDays }, logRows: resultDays.length }
  }
  if (mode === "snapshots" || mode === "agents") {
    const [owned, days] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => rawSnapshots(db, workspaceId, first, today),
    ] as const)
    if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
    return { status: 200, etag: await formatUsageEtag(metaFromSnapshots(days), scopeKey), rawJson: stitchSnapshots(days, mode), logRows: days.length }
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
