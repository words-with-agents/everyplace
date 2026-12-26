import type { UsageBody } from "../server/utils/everyplace-schemas"
import type { InferOutput } from "valibot"

export type UsageSnapshotRow = InferOutput<typeof UsageBody>["rows"][number]
export type UsageRow = UsageSnapshotRow & { day: string; machineId: string }
export interface UsageSnapshot {
  machineId: string
  day: string
  rows: UsageSnapshotRow[]
}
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

export function machineIds(rows: UsageRow[]) {
  return [...new Set(rows.map(row => row.machineId))].sort()
}

function add(into: Totals, row: UsageRow) {
  into.calls += row.calls
  into.errors += row.errors
  into.timed += row.timed
  into.durationMs += row.durationMs
}
const empty = (): Totals => ({ calls: 0, errors: 0, timed: 0, durationMs: 0 })

function rank(rows: UsageRow[], by: (row: UsageRow) => { key: string; name: string; server: string }, names: readonly string[] = []): Ranked[] {
  const map = new Map<string, Ranked>()
  for (const name of names) map.set(name, { key: name, name, server: "", ...empty(), avgMs: null })
  for (const row of rows) {
    const id = by(row)
    let entry = map.get(id.key)
    if (!entry) {
      entry = { ...id, ...empty(), avgMs: null }
      map.set(id.key, entry)
    }
    add(entry, row)
  }
  const list = [...map.values()]
  for (const entry of list) entry.avgMs = entry.timed ? entry.durationMs / entry.timed : null
  return list.sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs || a.name.localeCompare(b.name))
}

export function summarize(rows: UsageRow[], options: { range: UsageRange; machineId?: string; now?: number; skillNames?: readonly string[] }): UsageSummary {
  const days = windowDays(options.range, options.now ?? Date.now())
  const inWindow = new Set(days)
  const byDay = new Map<string, UsageDay>(days.map(day => [day, { day, calls: 0, errors: 0, sessions: 0 }]))
  const activity = empty()
  const mcp = empty()
  const sessionRows: UsageRow[] = []
  const mcpRows: UsageRow[] = []
  const toolRows: UsageRow[] = []
  const skillRows: UsageRow[] = []
  let sessions = 0
  let hasPicked = false
  let hasNonModel = false
  for (const row of rows) {
    if (!inWindow.has(row.day) || (options.machineId && row.machineId !== options.machineId)) continue
    hasPicked = true
    if (row.kind === "model") continue
    hasNonModel = true
    const day = byDay.get(row.day)!
    if (row.kind === "session") {
      day.sessions += row.calls
      sessions += row.calls
      sessionRows.push(row)
      continue
    }
    day.calls += row.calls
    day.errors += row.errors
    add(activity, row)
    if (row.kind === "mcp") {
      add(mcp, row)
      mcpRows.push(row)
    } else if (row.kind === "tool") {
      toolRows.push(row)
    } else if (row.kind === "skill") {
      skillRows.push(row)
    }
  }
  const named = (row: UsageRow) => ({ key: row.name, name: row.name, server: "" })
  return {
    days: [...byDay.values()],
    sessions: rank(sessionRows, named),
    mcpServers: rank(mcpRows, row => ({ key: row.server, name: row.server || "unknown", server: row.server })),
    mcpTools: rank(mcpRows, row => ({ key: `${row.server}\0${row.name}`, name: row.name, server: row.server })),
    builtins: rank(toolRows, named),
    skills: rank(skillRows, named, hasPicked ? options.skillNames : undefined),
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
