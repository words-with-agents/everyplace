import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { safeParse } from "valibot"
// @ts-expect-error plain JavaScript package
import { collect, sharedSummary, summary } from "../cli/src/usage/index.mjs"
import { UsageBody } from "../server/utils/everyplace-schemas.ts"
import { dailyTokens, formatShare, formatTokens, formatUsd, mergeUsage, mergeUsageByMachine, MODEL_PRICES, normalizeModel, previousUsage, priceFor } from "../shared/usage-cost.ts"
import type { UsageRow, UsageSnapshot } from "../shared/usage-view.ts"
import { expandUsageSnapshots, summarize } from "../shared/usage-view.ts"

const NOW = Date.now()
const stamp = (ms: number) => new Date(NOW - 60_000 + ms).toISOString()
const day = new Date(NOW - 60_000).toISOString().slice(0, 10)
const jsonl = (lines: object[]) => lines.map(l => JSON.stringify(l)).join("\n") + "\n"

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "everyplace-tokens-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  return { home, data: join(home, "data"), write }
}

const usage = (extra = {}) => ({ input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40, ...extra })
const claude = [
  { type: "assistant", sessionId: "s1", timestamp: stamp(0), message: { id: "msg_1", model: "claude-sonnet-4-5-20250929", content: [], usage: usage({ output_tokens: 1 }) } },
  // Streaming repeats the message with its final output count.
  { type: "assistant", sessionId: "s1", timestamp: stamp(10), message: { id: "msg_1", model: "claude-sonnet-4-5-20250929", content: [], usage: usage() } },
  { type: "assistant", sessionId: "s1", timestamp: stamp(20), message: { id: "msg_2", model: "claude-opus-4-1[1m]", content: [], usage: usage({ input_tokens: 5 }) } },
  { type: "assistant", sessionId: "s1", timestamp: stamp(30), message: { id: "msg_3", model: "<synthetic>", content: [], usage: usage() } },
]
const info = (total: number) => ({ last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1050 }, total_token_usage: { total_tokens: total } })
const codex = [
  { timestamp: stamp(0), type: "session_meta", payload: { id: "00000000-0000-4000-8000-000000000001" } },
  { timestamp: stamp(1), type: "turn_context", payload: { model: "gpt-5.1-codex" } },
  { timestamp: stamp(2), type: "event_msg", payload: { type: "token_count", info: info(1050) } },
  { timestamp: stamp(3), type: "event_msg", payload: { type: "token_count", info: info(1050) } },
  { timestamp: stamp(4), type: "event_msg", payload: { type: "token_count", info: null } },
]

test("model token counts are collected once per message and shared without names or text", async (t) => {
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "p", "a.jsonl"), jsonl(claude))
  write(join(home, ".codex", "sessions", "rollout-2026-01-01T00-00-00-00000000-0000-4000-8000-000000000001.jsonl"), jsonl(codex))
  await collect({ home, data, now: NOW })
  const shared = sharedSummary(data, NOW).filter((row: { kind: string }) => row.kind === "model")
  const base = { server: "", errors: 0, timed: 0, durationMs: 0, day }
  assert.deepEqual(shared, [
    { ...base, source: "claude", name: "claude-opus-4-1", calls: 1, kind: "model", tokens: { input: 5, cacheRead: 3000, cacheWrite: 200, output: 40 } },
    { ...base, source: "claude", name: "claude-sonnet-4-5-20250929", calls: 1, kind: "model", tokens: { input: 10, cacheRead: 3000, cacheWrite: 200, output: 40 } },
    { ...base, source: "codex", name: "gpt-5.1-codex", calls: 1, kind: "model", tokens: { input: 200, cacheRead: 800, cacheWrite: 0, output: 50 } },
  ])
  const body = { day, updatedAt: NOW, rows: shared.map(({ day: _day, ...row }: { day: string }) => row) }
  assert.ok(safeParse(UsageBody, body).success)
  assert.equal(summary(data, { now: NOW }).some((row: { kind: string }) => row.kind === "model"), false)
})

test("the schema asks model rows for a source and counts and nothing else for them", () => {
  const model = { kind: "model", name: "gpt-5", server: "", calls: 1, errors: 0, timed: 0, durationMs: 0, source: "codex", tokens: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 } }
  const ok = (rows: object[]) => safeParse(UsageBody, { day: "2026-12-12", updatedAt: Date.parse("2026-12-12T12:00:00Z"), rows }).success
  assert.ok(ok([model]))
  assert.ok(ok([model, { ...model, source: "claude" }]))
  assert.ok(!ok([model, model]))
  assert.ok(!ok([{ ...model, source: undefined }]))
  assert.ok(!ok([{ ...model, kind: "tool" }]))
  assert.ok(!ok([{ ...model, tokens: { ...model.tokens, prompt: "text" } }]))
})

const row = (extra: Partial<UsageRow>): UsageRow => ({ day: "2026-12-12", machineId: "a", kind: "model", name: "claude-sonnet-4-5", server: "", calls: 1, errors: 0, timed: 0, durationMs: 0, source: "claude", tokens: { input: 1_000_000, cacheRead: 2_000_000, cacheWrite: 1_000_000, output: 100_000 }, ...extra })
const session = (extra: Partial<UsageRow>) => row({ kind: "session", name: "claude", source: undefined, tokens: undefined, ...extra })
const now = Date.parse("2026-12-12T12:00:00Z")

test("cost follows each model's price and unpriced models are left out of it", () => {
  const merged = mergeUsage([
    row({}), row({ source: "codex", name: "gpt-5", tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } }),
    row({ name: "claude-future-9", tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } }),
    session({ calls: 2 }), session({ name: "codex" }),
  ], { range: 7, now })
  // Sonnet: 3 + 0.6 + 3.75 + 1.5, GPT-5: 1.25
  assert.equal(merged.costUsd.toFixed(4), "10.1000")
  assert.equal(merged.totalTokens, 6_100_000)
  assert.equal(merged.unpricedShare.toFixed(4), (1 / 6.1).toFixed(4))
  assert.equal(merged.cacheSavingsUsd.toFixed(4), "5.4000")
  assert.equal(merged.sessions, 3)
  assert.deepEqual(merged.providers.map(p => [p.provider, p.sessions]), [["claude", 2], ["codex", 1]])
  assert.equal(merged.models.find(m => m.model === "claude-future-9")!.priced, false)
  assert.equal(merged.days.at(-1)!.costUsd.toFixed(4), "10.1000")
  assert.equal(merged.models.reduce((sum, m) => sum + m.costShare, 0).toFixed(6), "1.000000")
})

test("daily tokens add up to the same totals in every grouping", () => {
  const rows = [row({}), row({ machineId: "b", name: "claude-haiku-4-5" }), row({ day: "2026-11-20" }), row({ source: "codex", name: "gpt-5" }), row({ kind: "session" })]
  const { days } = mergeUsage(rows, { range: 30, now })
  for (const group of ["model", "provider", "computer", "type"] as const) {
    const parts = [...dailyTokens(rows, group, { range: 30, now }).values()]
    assert.deepEqual(days.map((_, i) => parts.reduce((sum, part) => sum + part[i]!, 0)), days.map(day => day.totalTokens), group)
  }
  assert.deepEqual([...dailyTokens(rows, "provider", { range: 30, now, machineId: "b" }).keys()], ["claude"])
  assert.deepEqual([...dailyTokens(rows, "computer", { range: 30, now, hidden: ["claude"] }).keys()], [row({}).machineId])
})

test("the period, computer and provider filters narrow the totals", () => {
  const rows = [row({}), row({ machineId: "b", name: "claude-haiku-4-5" }), row({ day: "2026-11-20" }), row({ source: "codex", name: "gpt-5" })]
  assert.equal(mergeUsage(rows, { range: 30, now }).models.length, 3)
  assert.equal(mergeUsage(rows, { range: 7, now }).models.length, 3)
  assert.equal(mergeUsage(rows, { range: 30, machineId: "b", now }).models.length, 1)
  assert.deepEqual(mergeUsage(rows, { range: 30, hidden: ["codex"], now }).providers.map(p => p.provider), ["claude"])
  assert.ok(mergeUsage(rows, { range: 30, hidden: ["codex", "claude"], now }).empty)
})

test("a price override replaces the built-in price", () => {
  const rows = [row({ name: "claude-future-9", tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } })]
  const prices = { "claude-future-9": { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 } }
  assert.equal(mergeUsage(rows, { range: 7, now }).costUsd, 0)
  assert.equal(mergeUsage(rows, { range: 7, prices, now }).costUsd, 2)
  assert.equal(priceFor("claude-sonnet-4-5-20250929")!.input, 3)
  assert.equal(priceFor("gpt-5.1-codex-mini")!.input, 0.25)
  assert.equal(priceFor("gpt-5.1-codex")!.input, 1.25)
})

test("models are priced by exact id at the providers' current rates", () => {
  const rates = (model: string) => { const p = priceFor(model); return p && [p.input, p.output, p.cacheRead, p.cacheWrite] }
  for (const model of ["claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5"]) assert.deepEqual(rates(model), [5, 25, 0.5, 6.25], model)
  assert.deepEqual(rates("claude-opus-4-1"), [15, 75, 1.5, 18.75])
  assert.deepEqual(rates("claude-opus-4"), [15, 75, 1.5, 18.75])
  assert.deepEqual(rates("claude-opus-5-5"), [4, 20, 0.2, 5])
  assert.deepEqual(rates("claude-sonnet-4-6"), [3, 15, 0.3, 3.75])
  assert.deepEqual(rates("claude-sonnet-5-5"), [2, 10, 0.1, 2.5])
  assert.deepEqual(rates("claude-haiku-4-5"), [1, 5, 0.1, 1.25])
  assert.deepEqual(rates("claude-haiku-5-5"), [0.1, 0.5, 0.01, 0.125])
  assert.deepEqual(rates("gpt-5.5"), [5, 30, 0.5, 5])
  assert.deepEqual(rates("gpt-5-pro"), [15, 120, 15, 15])
  assert.deepEqual(rates("gpt-5.1-codex-mini"), [0.25, 2, 0.025, 0.25])
})

test("dates, context variants and provider prefixes do not change the price", () => {
  assert.equal(priceFor("claude-sonnet-4-5-20250929"), MODEL_PRICES["claude-sonnet-4-5"])
  assert.equal(priceFor("claude-opus-4-20250514"), MODEL_PRICES["claude-opus-4"])
  assert.equal(priceFor("claude-opus-4-8[1m]"), MODEL_PRICES["claude-opus-4-8"])
  assert.equal(priceFor("Claude-Opus-4-5@20251101"), MODEL_PRICES["claude-opus-4-5"])
  assert.equal(priceFor("anthropic/claude-haiku-4-5"), MODEL_PRICES["claude-haiku-4-5"])
  assert.equal(priceFor("openai/gpt-5.5"), MODEL_PRICES["gpt-5.5"])
  assert.equal(priceFor("gpt-5-2025-08-07"), MODEL_PRICES["gpt-5"])
  assert.equal(normalizeModel(" GPT-5.5 "), "gpt-5.5")
})

test("an unknown model has no price, not a neighbour's", () => {
  for (const model of ["claude-opus-4-9", "claude-opus", "claude-sonnet-4-7", "claude-3-7-sonnet-20250219", "gpt-5.5-mini", "gpt-5.1-codex-pro", "gpt-9", "other", ""]) assert.equal(priceFor(model), null, model)
})

test("model rows stay out of the tool activity summary", () => {
  const activity = summarize([row({}), session({ calls: 2 })], { range: 7, now })
  assert.equal(activity.totals.activity.calls, 0)
  assert.equal(activity.totals.sessions, 2)
  assert.ok(summarize([row({})], { range: 7, now }).empty)
})

test("figures read like T3 Code's", () => {
  assert.equal(formatTokens(999), "999")
  assert.equal(formatTokens(999_999), "1M")
  assert.equal(formatTokens(12_345), "12.3K")
  assert.equal(formatTokens(4_200_000_000), "4.2B")
  assert.equal(formatUsd(1234.5), "$1,234.50")
  assert.equal(formatUsd(0), "$0.00")
  assert.equal(formatUsd(-42.1), "-$42.10")
  assert.equal(formatShare(0), "0.0%")
  assert.equal(formatShare(0.00001), "<0.1%")
  assert.equal(formatShare(0.99999), ">99.9%")
  assert.equal(formatShare(0.4567), "45.7%")
})

test("mergeUsage price memoization stays isolated per call and respects overrides", () => {
  const rows = [
    row({ day: "2026-12-11", name: "claude-sonnet-4-5-20250929", tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } }),
    row({ day: "2026-12-12", name: "claude-sonnet-4-5-20250929", tokens: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 } }),
  ]
  assert.equal(mergeUsage(rows, { range: 7, now }).costUsd, 6)
  assert.equal(mergeUsage(rows, { range: 7, now, prices: { "claude-sonnet-4-5-20250929": { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 } } }).costUsd, 10)
  assert.equal(mergeUsage(rows, { range: 7, now }).costUsd, 6)
})

test("tokensQuery uses the partial events_model_ts index instead of scanning events", async (t) => {
  const { open, tokensQuery } = await import("../cli/src/usage/store.mjs")
  const { home, data, write } = setup(t)
  write(join(home, ".claude", "projects", "p", "a.jsonl"), jsonl(claude))
  await collect({ home, data, now: NOW })
  const db = open(data, { create: false })
  t.after(() => db.close())
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${tokensQuery}`).all(0, NOW + 86_400_000).map((r: { detail: string }) => r.detail).join(" | ")
  assert.match(plan, /SEARCH events USING INDEX events_model_ts/)
  assert.doesNotMatch(plan, /SCAN events/)
})

test("mergeUsageByMachine matches per-machine mergeUsage in a single pass", () => {
  const rows = [
    row({ machineId: "a", day: "2026-12-12", name: "claude-sonnet-4-5" }),
    row({ machineId: "a", day: "2026-12-11", source: "codex", name: "gpt-5", tokens: { input: 500_000, cacheRead: 0, cacheWrite: 0, output: 100_000 } }),
    row({ machineId: "b", day: "2026-12-12", name: "claude-haiku-4-5" }),
    row({ machineId: "b", day: "2026-10-01", name: "claude-sonnet-4-5" }),
    row({ machineId: "c", day: "2026-12-12", name: "claude-future-9" }),
    session({ machineId: "a", calls: 3 }),
    session({ machineId: "a", name: "codex", calls: 2 }),
    session({ machineId: "b", calls: 1 }),
  ]
  for (const options of [
    { range: 7 as const, now },
    { range: 7 as const, now, hidden: ["codex" as const] },
    { range: 7 as const, now, prices: { "claude-future-9": { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 } } },
  ]) {
    const grouped = mergeUsageByMachine(rows, options)
    for (const machineId of ["a", "b", "c", "missing"]) {
      const expected = mergeUsage(rows, { ...options, machineId })
      const actual = grouped.get(machineId) ?? { totalTokens: 0, costUsd: 0, sessions: 0 }
      assert.equal(actual.totalTokens, expected.totalTokens)
      assert.equal(actual.sessions, expected.sessions)
      assert.ok(Math.abs(actual.costUsd - expected.costUsd) < 1e-9)
    }
  }
})

test("snapshot-native usage cost helpers match flat rows and skip non-matching snapshots", () => {
  const strip = ({ day: _day, machineId: _machineId, ...rest }: UsageRow) => rest
  const snapshots: UsageSnapshot[] = [
    // Coverage anchor on first day of previous 7d window (2026-11-29) for machine a only
    { machineId: "a", day: "2026-11-29", rows: [strip(row({ kind: "tool", name: "Bash", source: undefined, tokens: undefined }))] },
    { machineId: "a", day: "2026-12-03", rows: [strip(row({ name: "claude-sonnet-4-5" })), strip(session({ calls: 2 }))] },
    { machineId: "a", day: "2026-12-12", rows: [strip(row({ name: "claude-sonnet-4-5" })), strip(row({ source: "codex", name: "gpt-5", tokens: { input: 500_000, cacheRead: 0, cacheWrite: 0, output: 100_000 } })), strip(session({ calls: 3 }))] },
    // Empty snapshot on first day must NOT count as coverage for machine b
    { machineId: "b", day: "2026-11-29", rows: [] },
    { machineId: "b", day: "2026-12-12", rows: [strip(row({ source: "codex", name: "gpt-5", tokens: { input: 200_000, cacheRead: 0, cacheWrite: 0, output: 50_000 } }))] },
    // Uncovered machine with only non-agent tool rows does not block previousUsage
    { machineId: "c", day: "2026-12-12", rows: [strip(row({ kind: "tool", name: "Read", source: undefined, tokens: undefined }))] },
  ]
  const flat = expandUsageSnapshots(snapshots)

  for (const options of [
    { range: 7 as const, now },
    { range: 7 as const, now, machineId: "a" },
    { range: 7 as const, now, hidden: ["codex" as const] },
    { range: 30 as const, now },
    { range: 90 as const, now },
  ]) {
    assert.deepEqual(mergeUsage(snapshots, options), mergeUsage(flat, options))
    assert.deepEqual(previousUsage(snapshots, options), previousUsage(flat, options))
    for (const group of ["model", "provider", "computer", "type"] as const) {
      assert.deepEqual(dailyTokens(snapshots, group, options), dailyTokens(flat, group, options))
    }
  }
  assert.deepEqual(mergeUsageByMachine(snapshots, { range: 7, now }), mergeUsageByMachine(flat, { range: 7, now }))
  assert.deepEqual(mergeUsageByMachine(snapshots, { range: 7, now, hidden: ["codex"] }), mergeUsageByMachine(flat, { range: 7, now, hidden: ["codex"] }))

  // Machine b has an empty snapshot at first day + codex row today -> previousUsage is undefined when codex is visible
  assert.equal(previousUsage(snapshots, { range: 7, now }), undefined)
  // Hiding codex or filtering to covered machine a allows previousUsage to compute the previous 7d window
  assert.ok(previousUsage(snapshots, { range: 7, now, hidden: ["codex"] }) !== undefined)
  assert.ok(previousUsage(snapshots, { range: 7, now, machineId: "a" }) !== undefined)
  assert.equal(previousUsage(snapshots, { range: 90, now }), undefined)

  // Verify non-matching snapshots' row arrays are never traversed
  let skippedReads = 0
  const tracked: UsageSnapshot[] = snapshots.map((snap) => {
    const inCurrentA = snap.machineId === "a" && snap.day === "2026-12-12"
    if (inCurrentA) return snap
    return {
      machineId: snap.machineId,
      day: snap.day,
      get rows() {
        skippedReads++
        return snap.rows
      },
    }
  })
  assert.equal(mergeUsage(tracked, { range: 7, machineId: "a", now }).sessions, 3)
  assert.equal(dailyTokens(tracked, "model", { range: 7, machineId: "a", now }).size, 2)
  assert.equal(skippedReads, 0)

  let outOfWindowReads = 0
  const trackedWindow: UsageSnapshot[] = snapshots.map((snap) => {
    if (snap.day === "2026-12-12") return snap
    return {
      machineId: snap.machineId,
      day: snap.day,
      get rows() {
        outOfWindowReads++
        return snap.rows
      },
    }
  })
  assert.equal(mergeUsageByMachine(trackedWindow, { range: 7, now }).size, 2)
  assert.equal(outOfWindowReads, 0)
})
