import assert from "node:assert/strict"
import { test } from "node:test"
import { aggregateUsage, claudeTokens, codexTokens, priceFor } from "@everyplace/ai-usage"

test("Codex cache and reasoning tokens are subsets, Claude writes and reads are additional input", () => {
  assert.deepEqual(codexTokens({ input_tokens: 8, cached_input_tokens: 10, output_tokens: 2, reasoning_output_tokens: 1 }),
    { input: 0, cacheRead: 8, cacheWrite: 0, output: 2 })
  assert.deepEqual(claudeTokens({ input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: -1 }),
    { input: 2, cacheRead: 5, cacheWrite: 3, output: 0 })
  assert.equal(priceFor("constructor"), null)
})

test("exact model prices respect overrides and aliases still use the standard rate", () => {
  const model = "claude-sonnet-4-5"
  const prices = { [model]: { input: 1, output: 2, cacheRead: 0, cacheWrite: 1 } }
  assert.equal(priceFor(model, prices), prices[model])
  assert.equal(priceFor("anthropic/claude-sonnet-4-5-20250929", prices), priceFor(model))
})

const record = {
  source: "claude", actor: "human", session: "s1", run: "r1", project: "demo", pr: "p1",
  model: "claude-sonnet-4-5", id: "m1", tokens: { input: 1e6, cacheRead: 2e6, cacheWrite: 1e6, output: 1 },
}

test("replayed messages use the largest counts once per session, distinct sessions count separately", () => {
  const events = [record, { ...record, tokens: { ...record.tokens, output: 100000 } }, { ...record, session: "s2", costUsd: 0 }]
  const [total] = aggregateUsage(events)
  assert.equal(total.calls, 2)
  assert.equal(total.totalTokens, 8100001)
  assert.equal(total.cacheHitRate, 0.5)
  assert.equal(total.estimatedUsd, 8.85)
  assert.equal(total.measuredUsd, 0)
  assert.equal(total.unpricedTokens, 0)
  assert.equal(aggregateUsage(events, { groupBy: "session" }).length, 2)
  for (const groupBy of ["actor", "project", "run", "pr"]) assert.equal(aggregateUsage(events, { groupBy })[0].key, record[groupBy])
})

test("missing attribution and unpriced costs are explicit, a measured zero wins over estimation", () => {
  const [row] = aggregateUsage([{ ...record, actor: null, model: "future-model" }])
  assert.equal(row.key, "unknown")
  assert.equal(row.measuredUsd, null)
  assert.equal(row.estimatedUsd, null)
  assert.equal(row.unpricedTokens, 4000001)
  const [charged] = aggregateUsage([record, { ...record, costUsd: 0 }])
  assert.equal(charged.measuredUsd, 0)
  assert.equal(charged.estimatedUsd, null)
})

test("aggregateUsage caches model price lookups once per distinct model", () => {
  let lookups = 0
  const prices = new Proxy({ "claude-sonnet-4-5": { input: 1, output: 2, cacheRead: 0, cacheWrite: 1 }, "custom-undef": undefined }, {
    getOwnPropertyDescriptor(target, prop) {
      lookups++
      return Reflect.getOwnPropertyDescriptor(target, prop)
    },
  })
  const models = ["claude-sonnet-4-5", "anthropic/claude-sonnet-4-5-20250929", "future-model", "custom-undef"]
  const events = Array.from({ length: 400 }, (_, i) => ({
    source: "claude", actor: "human", session: "s1", model: models[i % models.length],
    tokens: { input: 1000, cacheRead: 2000, cacheWrite: 500, output: 100 },
  }))
  const [row] = aggregateUsage(events, { prices })
  assert.equal(lookups, models.length)
  assert.equal(row.calls, 400)
  assert.equal(row.unpricedTokens, 200 * 3600)
  assert.ok(row.estimatedUsd > 0)
})
