import type { UsageBody } from "../server/utils/everyplace-schemas"
import type { InferOutput } from "valibot"

export type UsageSnapshotRow = InferOutput<typeof UsageBody>["rows"][number]
export type UsageRow = UsageSnapshotRow & { day: string; machineId: string }
export interface UsageSnapshot {
  machineId: string
  day: string
  rows: UsageSnapshotRow[]
}
export type UsageSource = readonly UsageRow[] | readonly UsageSnapshot[]
export interface SkillUsageSummary {
  empty: boolean
  hasRows: boolean
  skills: { name: string; calls: number; errors: number }[]
}
export interface ModelUsageSummary {
  models: string[]
}
export interface PluginUsageSummary {
  days: { day: string; calls: number; errors: number }[]
}
export const usageRanges = [7, 30, 90] as const
export type UsageRange = typeof usageRanges[number]

export function expandUsageSnapshots(snapshots: readonly UsageSnapshot[]): UsageRow[] {
  const rows: UsageRow[] = []
  for (const snapshot of snapshots) {
    for (const row of snapshot.rows) rows.push({ ...row, day: snapshot.day, machineId: snapshot.machineId })
  }
  return rows
}

export interface Ranked {
  key: string
  name: string
  server: string
  calls: number
  errors: number
  timed: number
  durationMs: number
  /** Average over timed calls only; null when no call was timed. */
  avgMs: number | null
}
export interface Totals {
  calls: number
  errors: number
  timed: number
  durationMs: number
}
export interface UsageDay {
  day: string
  calls: number
  errors: number
  sessions: number
}
export interface UsageSummary {
  days: UsageDay[]
  sessions: Ranked[]
  mcpServers: Ranked[]
  mcpTools: Ranked[]
  builtins: Ranked[]
  skills: Ranked[]
  totals: { sessions: number; activity: Totals; mcp: Totals }
  empty: boolean
}

const DAY = 86_400_000

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function windowDays(range: UsageRange, now: number) {
  const end = Date.parse(utcDay(now))
  return Array.from({ length: range }, (_, i) => utcDay(end - (range - 1 - i) * DAY))
}

export function isUsageSnapshots(source: UsageSource): source is readonly UsageSnapshot[] {
  return source.length > 0 && "rows" in source[0]!
}

export function hasUsageRows(source: UsageSource): boolean {
  if (!isUsageSnapshots(source)) return source.length > 0
  for (let i = 0; i < source.length; i++) {
    if (source[i]!.rows.length > 0) return true
  }
  return false
}

export function machineIds(source: UsageSource) {
  const ids = new Set<string>()
  if (isUsageSnapshots(source)) {
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (snapshot.rows.length) ids.add(snapshot.machineId)
    }
  } else {
    for (let i = 0; i < source.length; i++) ids.add(source[i]!.machineId)
  }
  return [...ids].sort()
}

function add(into: Totals, row: UsageSnapshotRow) {
  into.calls += row.calls
  into.errors += row.errors
  into.timed += row.timed
  into.durationMs += row.durationMs
}
const empty = (): Totals => ({ calls: 0, errors: 0, timed: 0, durationMs: 0 })

function addRank(map: Map<string, Ranked>, key: string, name: string, server: string, row: UsageSnapshotRow) {
  let entry = map.get(key)
  if (!entry) {
    entry = { key, name, server, ...empty(), avgMs: null }
    map.set(key, entry)
  }
  add(entry, row)
}

function finishRank(map: Map<string, Ranked>): Ranked[] {
  const list = [...map.values()]
  for (let i = 0; i < list.length; i++) {
    const entry = list[i]!
    entry.avgMs = entry.timed ? entry.durationMs / entry.timed : null
  }
  return list.sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs || a.name.localeCompare(b.name))
}

export function summarize(source: UsageSource, options: { range: UsageRange; machineId?: string; now?: number; skillNames?: readonly string[] }): UsageSummary {
  const days = windowDays(options.range, options.now ?? Date.now())
  const byDay = new Map<string, UsageDay>(days.map(day => [day, { day, calls: 0, errors: 0, sessions: 0 }]))
  const filterMachine = options.machineId
  const activity = empty()
  const mcp = empty()
  const sessionMap = new Map<string, Ranked>()
  const mcpServerMap = new Map<string, Ranked>()
  const mcpToolMap = new Map<string, Ranked>()
  const builtinMap = new Map<string, Ranked>()
  const skillMap = new Map<string, Ranked>()
  let sessions = 0
  let hasPicked = false
  let hasNonModel = false

  const visit = (row: UsageSnapshotRow, day: UsageDay) => {
    if (row.kind === "model") return
    hasNonModel = true
    if (row.kind === "session") {
      day.sessions += row.calls
      sessions += row.calls
      addRank(sessionMap, row.name, row.name, "", row)
      return
    }
    day.calls += row.calls
    day.errors += row.errors
    add(activity, row)
    if (row.kind === "mcp") {
      add(mcp, row)
      addRank(mcpServerMap, row.server, row.server || "unknown", row.server, row)
      addRank(mcpToolMap, `${row.server}\0${row.name}`, row.name, row.server, row)
    } else if (row.kind === "tool") {
      addRank(builtinMap, row.name, row.name, "", row)
    } else if (row.kind === "skill") {
      addRank(skillMap, row.name, row.name, "", row)
    }
  }

  if (isUsageSnapshots(source)) {
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (filterMachine && snapshot.machineId !== filterMachine) continue
      const day = byDay.get(snapshot.day)
      if (!day || !snapshot.rows.length) continue
      hasPicked = true
      const rows = snapshot.rows
      for (let j = 0; j < rows.length; j++) visit(rows[j]!, day)
    }
  } else {
    for (let i = 0; i < source.length; i++) {
      const row = source[i]!
      if (filterMachine && row.machineId !== filterMachine) continue
      const day = byDay.get(row.day)
      if (!day) continue
      hasPicked = true
      visit(row, day)
    }
  }

  if (hasPicked && options.skillNames) {
    for (const name of options.skillNames) {
      if (!skillMap.has(name)) skillMap.set(name, { key: name, name, server: "", ...empty(), avgMs: null })
    }
  }

  return {
    days: [...byDay.values()],
    sessions: finishRank(sessionMap),
    mcpServers: finishRank(mcpServerMap),
    mcpTools: finishRank(mcpToolMap),
    builtins: finishRank(builtinMap),
    skills: finishRank(skillMap),
    totals: { sessions, activity, mcp },
    empty: !hasNonModel,
  }
}

export function formatDuration(ms: number | null) {
  if (ms == null) return "–"
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 10) return `${Math.round(s * 10) / 10} s`
  if (Math.round(s) < 60) return `${Math.round(s)} s`
  const min = Math.floor(Math.round(s) / 60)
  if (min < 60) return `${min} min${Math.round(s) % 60 ? ` ${Math.round(s) % 60} s` : ""}`
  const h = Math.floor(min / 60)
  return `${h} h${min % 60 ? ` ${min % 60} min` : ""}`
}

export const totalTime = (item: Totals) => (item.timed ? item.durationMs : null)

export const errorRate = (item: Pick<Totals, "calls" | "errors">) => (item.calls ? item.errors / item.calls : null)

export function formatPercent(value: number | null) {
  if (value == null) return "–"
  if (value === 0) return "0%"
  return value < 0.01 ? "<1%" : `${Math.round(value * 100)}%`
}

const SHORT_DAY = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" })
const shortDayCache = new Map<string, string>()

export function shortDay(day: string) {
  let formatted = shortDayCache.get(day)
  if (formatted !== undefined) return formatted
  formatted = SHORT_DAY.format(new Date(`${day}T00:00:00Z`))
  if (shortDayCache.size >= 400) shortDayCache.clear()
  shortDayCache.set(day, formatted)
  return formatted
}
