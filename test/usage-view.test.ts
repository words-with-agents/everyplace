import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import * as computer from "../app/utils/computer.ts"
import * as usageCost from "../shared/usage-cost.ts"
import * as usageView from "../shared/usage-view.ts"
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

test("UsageView slices trends from history on default load, skips dailyTokens/summarize on price edits, and stabilizes sparkline arrays", async (t) => {
  const sfc = readFileSync(new URL("../app/components/everyplace/UsageView.vue", import.meta.url), "utf8")
  const descriptor = parse(sfc, { filename: "UsageView.vue" }).descriptor
  const compiled = compileScript(descriptor, { id: "UsageView.vue", inlineTemplate: false })
  const { code } = transformSync(
    `import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watch } from "vue";\n${compiled.content}`,
    { loader: "ts", format: "cjs", supported: { "dynamic-import": false } },
  )

  let dailyTokensCalls = 0
  let summarizeCalls = 0
  const trackedCost = {
    ...usageCost,
    dailyTokens(...args: Parameters<typeof usageCost.dailyTokens>) {
      dailyTokensCalls++
      return usageCost.dailyTokens(...args)
    },
  }
  const trackedView = {
    ...usageView,
    summarize(...args: Parameters<typeof usageView.summarize>) {
      summarizeCalls++
      return usageView.summarize(...args)
    },
  }

  const baseNow = Date.parse("2026-12-20T12:00:00Z")
  const snapshots: UsageSnapshot[] = [
    // Model active in last 7 days on machine a
    {
      machineId: "a",
      day: "2026-12-19",
      rows: [
        { kind: "session", name: "claude", server: "", calls: 2, errors: 0, timed: 2, durationMs: 1000 },
        { kind: "tool", name: "Bash", server: "", calls: 5, errors: 0, timed: 5, durationMs: 500 },
        { kind: "model", source: "claude", name: "claude-sonnet-4-5", server: "", calls: 3, errors: 0, timed: 3, durationMs: 300, tokens: { input: 1000, cacheRead: 200, cacheWrite: 100, output: 300 } },
      ],
    },
    // Model active in last 30 days (not 7 days) on machine b
    {
      machineId: "b",
      day: "2026-12-01",
      rows: [
        { kind: "session", name: "codex", server: "", calls: 1, errors: 0, timed: 1, durationMs: 400 },
        { kind: "model", source: "codex", name: "gpt-5", server: "", calls: 2, errors: 0, timed: 2, durationMs: 200, tokens: { input: 500, cacheRead: 0, cacheWrite: 0, output: 100 } },
      ],
    },
    // Model active ONLY 60 days ago (in 90-day history, NOT in 30-day window)
    {
      machineId: "a",
      day: "2026-10-25",
      rows: [
        { kind: "model", source: "claude", name: "claude-old", server: "", calls: 1, errors: 0, timed: 1, durationMs: 100, tokens: { input: 800, cacheRead: 0, cacheWrite: 0, output: 50 } },
      ],
    },
  ]

  const preferences = vue.ref({
    range: 30 as usageView.UsageRange,
    hidden: [] as usageCost.UsageProvider[],
    prices: {} as Record<string, usageCost.ModelPrice>,
  })
  const scopeRef = vue.ref("")
  const mountedCallbacks: (() => void)[] = []

  interface UsageState {
    range: vue.WritableComputedRef<usageView.UsageRange>
    prices: vue.WritableComputedRef<Record<string, usageCost.ModelPrice>>
    group: vue.Ref<usageCost.UsageGroup>
    trends: vue.ComputedRef<Map<string, number[]>>
    activity: vue.ComputedRef<unknown>
    merged: vue.ComputedRef<usageCost.MergedUsage>
    listed: vue.ComputedRef<{ key: string; trend: number[]; sparkline: number[] }[]>
    load: () => Promise<void>
  }

  const mod: { exports: { default?: { setup: (props: object, ctx: object) => UsageState } } } = { exports: {} }
  const stub = { render: () => null }
  const loadMod = (name: string) => {
    if (name === "vue") return { ...vue, onMounted: (fn: () => void) => mountedCallbacks.push(fn) }
    if (name === "@vueuse/core") return { useEventListener() {}, useLocalStorage: () => preferences }
    if (name === "../../../shared/usage-cost") return trackedCost
    if (name === "../../../shared/usage-view") return trackedView
    if (name === "../../utils/computer") return computer
    return stub
  }

  new Function(
    "require", "module", "useEveryplaceSession", "useClock", "useComputerScope", "useComputerJobs", "$fetch",
    code,
  )(
    loadMod,
    mod,
    () => ({ data: vue.ref({ user: { views: ["usage"] } }) }),
    () => vue.ref(new Date(baseNow)),
    () => scopeRef,
    () => ({ reports: vue.ref([]) }),
    async () => ({ snapshots }),
  )

  const ws = {
    id: "ws-1",
    name: "Personal",
    logo: null,
    personal: true,
    revision: 1,
    primaryMachineId: "a",
    agentAccess: "off" as const,
    shareSessions: false,
    machines: [
      { id: "a", name: "Mac", icon: "tide" },
      { id: "b", name: "Linux", icon: "tower" },
    ],
    items: [],
    modelRules: [],
  }

  const effectScope = vue.effectScope()
  t.after(() => effectScope.stop())
  const state = effectScope.run(() => mod.exports.default!.setup({ workspace: ws }, { emit() {}, expose() {} }))!
  await state.load()
  await vue.nextTick()

  // Initial default load (group="model", range=30, !machineId, !hidden):
  // `history` calls dailyTokens ONCE (range=90), and `trends` slices from `history` WITHOUT a second dailyTokens scan!
  const initialTrends = state.trends.value
  assert.ok(state.activity.value)
  const initialListed = state.listed.value
  assert.equal(dailyTokensCalls, 1, "default load runs dailyTokens only once for history and slices trends from it")
  assert.equal(summarizeCalls, 1)

  const todayMs = Date.parse(usageView.utcDay(baseNow))
  const expected30 = usageCost.dailyTokens(snapshots, "model", { range: 30, now: todayMs })
  assert.deepEqual([...initialTrends], [...expected30], "30d sliced trends matches dailyTokens bit-for-bit and drops 60d-old model")
  assert.equal(initialTrends.has("claude:claude-old"), false, "model only active 60d ago is absent from 30d trends")

  // Sparklines in `listed` match `.slice(0, -1)` and keep identical array refs on re-reads.
  for (const row of initialListed) {
    assert.deepEqual(row.sparkline, row.trend.slice(0, -1))
  }
  assert.equal(state.listed.value[0]!.sparkline, initialListed[0]!.sparkline, "sparkline ref is stable")

  // 7d and 90d default load also slice/reuse history with 0 extra dailyTokens calls and exact parity.
  state.range.value = 7
  assert.deepEqual(
    [...state.trends.value],
    [...usageCost.dailyTokens(snapshots, "model", { range: 7, now: todayMs })],
    "7d sliced trends matches dailyTokens",
  )
  assert.equal(dailyTokensCalls, 1, "switching to 7d slices history without calling dailyTokens")

  state.range.value = 90
  assert.deepEqual(
    [...state.trends.value],
    [...usageCost.dailyTokens(snapshots, "model", { range: 90, now: todayMs })],
    "90d trends reuses history directly",
  )
  assert.equal(dailyTokensCalls, 1, "switching to 90d reuses history without calling dailyTokens")

  // Editing model prices recomputes `merged`, but skips BOTH `dailyTokens` (trends) and `summarize` (activity)!
  state.range.value = 30
  const trendsBeforePrice = state.trends.value
  const activityBeforePrice = state.activity.value
  const dailyBeforePrice = dailyTokensCalls
  const summarizeBeforePrice = summarizeCalls
  const costBefore = state.merged.value.costUsd

  state.prices.value = { "claude-sonnet-4-5": { input: 100, cacheRead: 10, cacheWrite: 120, output: 300 } }
  await vue.nextTick()
  const costAfter = state.merged.value.costUsd
  assert.notEqual(costAfter, costBefore, "price edit updates merged cost")
  assert.equal(state.trends.value, trendsBeforePrice, "price edit keeps trends ref identical")
  assert.equal(state.activity.value, activityBeforePrice, "price edit keeps activity ref identical")
  assert.equal(dailyTokensCalls, dailyBeforePrice, "price edit does not call dailyTokens")
  assert.equal(summarizeCalls, summarizeBeforePrice, "price edit does not call summarize")

  // Non-default filters (machineId, hidden, or other group) still compute exact dailyTokens.
  scopeRef.value = "a"
  assert.deepEqual(
    [...state.trends.value],
    [...usageCost.dailyTokens(snapshots, "model", { range: 30, machineId: "a", now: todayMs })],
    "machineId filter matches dailyTokens",
  )
  scopeRef.value = ""
  preferences.value.hidden = ["codex"]
  assert.deepEqual(
    [...state.trends.value],
    [...usageCost.dailyTokens(snapshots, "model", { range: 30, hidden: ["codex"], now: todayMs })],
    "hidden provider filter matches dailyTokens",
  )
  preferences.value.hidden = []
  state.group.value = "provider"
  assert.deepEqual(
    [...state.trends.value],
    [...usageCost.dailyTokens(snapshots, "provider", { range: 30, now: todayMs })],
    "provider group matches dailyTokens",
  )
})
