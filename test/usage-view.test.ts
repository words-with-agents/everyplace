import assert from "node:assert/strict"
import { test } from "node:test"
import { errorRate, expandUsageSnapshots, formatDuration, formatPercent, hasUsageRows, machineIds, shortDay, summarize, totalTime, windowDays } from "../shared/usage-view.ts"
import type { UsageRow, UsageSnapshot } from "../shared/usage-view.ts"

const now = Date.parse("2026-12-12T23:30:00Z")
const row = (extra: Partial<UsageRow>): UsageRow => ({
  day: "2026-12-12", machineId: "a", kind: "tool", name: "Bash", server: "", calls: 1, errors: 0, timed: 1, durationMs: 100, ...extra,
})

test("window ends today in UTC and has one entry per day", () => {
  const days = windowDays(7, now)
  assert.equal(days.length, 7)
  assert.equal(days[0], "2026-12-06")
  assert.equal(days.at(-1), "2026-12-12")
})

test("7 days leaves out older rows and the computer filter narrows", () => {
  const rows = [row({}), row({ day: "2026-12-01", calls: 5 }), row({ machineId: "b", calls: 2 })]
  assert.equal(summarize(rows, { range: 7, now }).totals.activity.calls, 3)
  assert.equal(summarize(rows, { range: 30, now }).totals.activity.calls, 8)
  assert.equal(summarize(rows, { range: 30, machineId: "b", now }).totals.activity.calls, 2)
  assert.deepEqual(machineIds(rows), ["a", "b"])
})

test("90 days includes the first UTC day and excludes the day before", () => {
  const rows = [row({ day: "2026-09-13", calls: 10 }), row({ day: "2026-09-14" }), row({ calls: 2 })]
  const summary = summarize(rows, { range: 90, now })
  assert.equal(summary.days.length, 90)
  assert.equal(summary.totals.activity.calls, 3)
  assert.equal(summarize(rows, { range: 30, now }).totals.activity.calls, 2)
})

test("sessions are counted apart from tool calls", () => {
  const s = summarize([row({ kind: "session", name: "claude", calls: 3 }), row({ kind: "session", name: "codex" }), row({})], { range: 7, now })
  assert.equal(s.totals.sessions, 4)
  assert.equal(s.totals.activity.calls, 1)
  assert.equal(s.days.at(-1)!.sessions, 4)
  assert.equal(s.days.at(-1)!.calls, 1)
  assert.deepEqual(s.sessions.map(r => r.name), ["claude", "codex"])
})

test("MCP rankings group by server and by server plus tool", () => {
  const s = summarize([
    row({ kind: "mcp", server: "gh", name: "issues", calls: 4, errors: 1, timed: 4, durationMs: 400 }),
    row({ kind: "mcp", server: "gh", name: "prs", calls: 2, timed: 2, durationMs: 100 }),
    row({ kind: "mcp", server: "fs", name: "issues", calls: 1 }),
  ], { range: 7, now })
  assert.deepEqual(s.mcpServers.map(r => [r.name, r.calls]), [["gh", 6], ["fs", 1]])
  assert.equal(s.mcpTools.length, 3)
  assert.equal(s.mcpServers[0]!.avgMs, 500 / 6)
  assert.equal(s.totals.mcp.calls, 7)
})

test("unknown time stays distinct from zero", () => {
  const s = summarize([row({ name: "Read", timed: 0, durationMs: 0 }), row({ name: "Edit", timed: 2, durationMs: 0, calls: 2 })], { range: 7, now })
  const [read, edit] = [s.builtins.find(r => r.name === "Read")!, s.builtins.find(r => r.name === "Edit")!]
  assert.equal(read.avgMs, null)
  assert.equal(edit.avgMs, 0)
  assert.equal(totalTime(read), null)
  assert.equal(totalTime(edit), 0)
  assert.equal(formatDuration(null), "–")
  assert.equal(formatDuration(0), "0 ms")
})

test("durations, error rates and empty summaries", () => {
  assert.equal(formatDuration(850), "850 ms")
  assert.equal(formatDuration(2400), "2.4 s")
  assert.equal(formatDuration(185_000), "3 min 5 s")
  assert.equal(formatDuration(7_800_000), "2 h 10 min")
  assert.equal(errorRate({ calls: 0, errors: 0 }), null)
  assert.equal(formatPercent(errorRate({ calls: 1000, errors: 1 })), "<1%")
  assert.equal(formatPercent(errorRate({ calls: 4, errors: 1 })), "25%")
  assert.equal(formatPercent(0), "0%")
  const none = summarize([], { range: 30, now })
  assert.equal(none.empty, true)
  assert.equal(none.days.length, 30)
})

test("the library distinguishes no reported calls from no shared activity", () => {
  const options = { range: 30, now, skillNames: ["review", "notes"] } as const
  const rows = [
    row({ kind: "skill", name: "review", calls: 3, errors: 1 }),
    row({ kind: "skill", name: "review", machineId: "b", calls: 2 }),
    row({ kind: "skill", name: "notes", day: "2026-11-01" }),
  ]
  const summary = summarize(rows, options)
  assert.deepEqual(summary.skills.map(r => [r.name, r.calls, r.errors]), [["review", 5, 1], ["notes", 0, 0]])
  assert.equal(summary.totals.activity.calls, 5)
  assert.deepEqual(summarize(rows, { ...options, machineId: "c" }).skills, [])
  assert.deepEqual(summarize([row({})], options).skills.map(r => r.calls), [0, 0])
})

test("shortDay matches UTC toLocaleDateString and caches repeated lookups", () => {
  for (const day of ["2026-01-01", "2026-02-28", "2026-07-04", "2026-12-31", "2026-01-01"]) {
    const expected = new Date(`${day}T00:00:00Z`).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" })
    assert.equal(shortDay(day), expected)
  }
})

test("single-pass summarize preserves model-only emptiness alongside skillNames", () => {
  const modelOnly = row({ kind: "model", name: "claude-sonnet-4-5", source: "claude", tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 } })
  const summary = summarize([modelOnly], { range: 7, now, skillNames: ["alpha", "beta"] })
  assert.equal(summary.empty, true)
  assert.deepEqual(summary.skills.map(s => [s.name, s.calls]), [["alpha", 0], ["beta", 0]])
  assert.equal(summary.totals.activity.calls, 0)
  assert.equal(summary.totals.sessions, 0)
})

test("snapshot-native helpers match expanded flat rows and skip non-matching snapshots", () => {
  const strip = ({ day: _day, machineId: _machineId, ...rest }: UsageRow) => rest
  const snapshots: UsageSnapshot[] = [
    { machineId: "empty-only", day: "2026-12-12", rows: [] },
    { machineId: "a", day: "2026-12-12", rows: [strip(row({ kind: "session", name: "claude", calls: 3 })), strip(row({ kind: "mcp", server: "gh", name: "issues", calls: 4, errors: 1, timed: 4, durationMs: 400 })), strip(row({ kind: "skill", name: "review", calls: 2 }))] },
    { machineId: "a", day: "2026-11-01", rows: [strip(row({ kind: "tool", name: "Read", calls: 9 }))] },
    { machineId: "b", day: "2026-12-12", rows: [strip(row({ kind: "model", source: "claude", name: "claude-sonnet-4-5", tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 } }))] },
  ]
  const flat = expandUsageSnapshots(snapshots)

  assert.equal(hasUsageRows(snapshots), true)
  assert.equal(hasUsageRows([{ machineId: "empty-only", day: "2026-12-12", rows: [] }]), false)
  assert.equal(hasUsageRows([]), false)
  assert.deepEqual(machineIds(snapshots), machineIds(flat))
  assert.deepEqual(machineIds(snapshots), ["a", "b"])

  for (const options of [
    { range: 7 as const, now, skillNames: ["review", "notes"] },
    { range: 30 as const, now, skillNames: ["review", "notes"] },
    { range: 90 as const, now, skillNames: ["review", "notes"] },
    { range: 7 as const, machineId: "a", now, skillNames: ["review", "notes"] },
    { range: 7 as const, machineId: "b", now, skillNames: ["review", "notes"] },
    { range: 7 as const, machineId: "empty-only", now, skillNames: ["review", "notes"] },
  ]) {
    assert.deepEqual(summarize(snapshots, options), summarize(flat, options))
  }

  let skippedRowReads = 0
  const tracked: UsageSnapshot[] = snapshots.map((snap) => {
    const isMatch = snap.machineId === "a" && snap.day === "2026-12-12"
    if (isMatch) return snap
    return {
      machineId: snap.machineId,
      day: snap.day,
      get rows() {
        skippedRowReads++
        return snap.rows
      },
    }
  })
  const filtered = summarize(tracked, { range: 7, machineId: "a", now })
  assert.equal(filtered.totals.activity.calls, 6)
  assert.equal(skippedRowReads, 0)
})
