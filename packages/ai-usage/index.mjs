const anthropic = (input, output, cacheRead = input / 10) => ({ input, output, cacheRead, cacheWrite: input * 1.25 })
const openai = (input, cached, output) => ({ input, output, cacheRead: cached, cacheWrite: input })

// Standard-tier list prices, read on 2026-12-14 from
// https://platform.claude.com/docs/en/about-claude/pricing and https://platform.openai.com/docs/pricing
// (model pages for the ones the pricing page no longer lists). Keys are normalised model ids.
// Left out on purpose: Claude 1-hour cache writes (2x input; the shared rows do not split them from
// 5-minute writes, so all writes use the 5-minute rate), Haiku 5.5's higher rate above 100K prompt
// tokens and GPT's above 272K, fast and batch tiers. Models not listed here are unpriced.
export const MODEL_PRICES = {
  "claude-fable-5-2": anthropic(8, 40, 0.2),
  "claude-mythos-5-2": anthropic(8, 40, 0.2),
  "claude-fable-5-1": anthropic(10, 50, 0.25),
  "claude-mythos-5-1": anthropic(10, 50, 0.25),
  "claude-fable-5": anthropic(10, 50),
  "claude-mythos-5": anthropic(10, 50),
  "claude-opus-5-5": anthropic(4, 20, 0.2),
  "claude-opus-5": anthropic(5, 25),
  "claude-opus-4-8": anthropic(5, 25),
  "claude-opus-4-7": anthropic(5, 25),
  "claude-opus-4-6": anthropic(5, 25),
  "claude-opus-4-5": anthropic(5, 25),
  "claude-opus-4-1": anthropic(15, 75),
  "claude-opus-4": anthropic(15, 75),
  "claude-sonnet-5-5": anthropic(2, 10, 0.1),
  "claude-sonnet-5": anthropic(2, 10),
  "claude-sonnet-4-6": anthropic(3, 15),
  "claude-sonnet-4-5": anthropic(3, 15),
  "claude-sonnet-4": anthropic(3, 15),
  "claude-haiku-5-5": anthropic(0.1, 0.5),
  "claude-haiku-4-5": anthropic(1, 5),
  "gpt-6.3-astra": openai(8, 0.4, 40),
  "gpt-6.2-astra": openai(8, 0.4, 40),
  "gpt-6-astra": openai(10, 1, 50),
  "gpt-6.2-sol": openai(2, 0.1, 10),
  "gpt-6.1-sol": openai(2, 0.1, 10),
  "gpt-6-sol": openai(2, 0.2, 10),
  "gpt-6.1-terra": openai(1, 0.05, 5),
  "gpt-6-luna": openai(0.1, 0.01, 0.5),
  "gpt-5.6-sol": openai(5, 0.5, 30),
  "gpt-5.6-terra": openai(2, 0.2, 12),
  "gpt-5.6-luna": openai(0.2, 0.02, 1.2),
  "gpt-5.5": openai(5, 0.5, 30),
  "gpt-5.5-pro": openai(30, 30, 180),
  "gpt-5.4": openai(2.5, 0.25, 15),
  "gpt-5.4-mini": openai(0.75, 0.075, 4.5),
  "gpt-5.4-nano": openai(0.2, 0.02, 1.25),
  "gpt-5.4-pro": openai(30, 30, 180),
  "gpt-5.3-codex": openai(1.75, 0.175, 14),
  "gpt-5.2": openai(1.75, 0.175, 14),
  "gpt-5.2-codex": openai(1.75, 0.175, 14),
  "gpt-5.2-pro": openai(21, 21, 168),
  "gpt-5.1": openai(1.25, 0.125, 10),
  "gpt-5.1-codex": openai(1.25, 0.125, 10),
  "gpt-5.1-codex-max": openai(1.25, 0.125, 10),
  "gpt-5.1-codex-mini": openai(0.25, 0.025, 2),
  "gpt-5": openai(1.25, 0.125, 10),
  "gpt-5-codex": openai(1.25, 0.125, 10),
  "gpt-5-mini": openai(0.25, 0.025, 2),
  "gpt-5-nano": openai(0.05, 0.005, 0.4),
  "gpt-5-pro": openai(15, 15, 120),
}

/** Lowercases a model id and drops what the price table does not key on: a provider prefix, a context variant such as "[1m]" and a date. */
export function normalizeModel(model) {
  return model.trim().toLowerCase().replace(/\[[^\]]*\]$/, "").replace(/^.*[/]/, "").replace(/^anthropic\./, "").replace(/(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/, "")
}

export function priceFor(model, overrides) {
  if (overrides !== undefined && Object.hasOwn(overrides, model)) return overrides[model]
  if (Object.hasOwn(MODEL_PRICES, model)) return MODEL_PRICES[model]
  const key = normalizeModel(model)
  return Object.hasOwn(MODEL_PRICES, key) ? MODEL_PRICES[key] : null
}

export const processedTokens = (t) => t.input + t.cacheRead + t.cacheWrite + t.output

export function tokenCost(tokens, price) {
  const cost = (count, rate) => (count * rate) / 1_000_000
  return { input: cost(tokens.input, price.input), cacheRead: cost(tokens.cacheRead, price.cacheRead), cacheWrite: cost(tokens.cacheWrite, price.cacheWrite), output: cost(tokens.output, price.output) }
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0

export function claudeTokens(usage) {
  return {
    input: count(usage.input_tokens), cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens), output: count(usage.output_tokens),
  }
}

export function codexTokens(usage) {
  // Codex includes cached input in input, and reasoning in output.
  const input = count(usage.input_tokens)
  const cacheRead = Math.min(input, count(usage.cached_input_tokens))
  return { input: input - cacheRead, cacheRead, cacheWrite: 0, output: count(usage.output_tokens) }
}

const fields = ["input", "cacheRead", "cacheWrite", "output"]
const measured = cost => Number.isFinite(cost) && cost >= 0

export function aggregateUsage(records, { groupBy = "actor", prices } = {}) {
  const groups = new Map()
  const priceCache = new Map()
  const calls = new Map()
  const add = (record) => {
    const key = record[groupBy] ?? "unknown"
    let row = groups.get(key)
    if (!row) {
      row = { key, calls: 0, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        totalTokens: 0, cacheHitRate: null, measuredUsd: null, estimatedUsd: null, unpricedTokens: 0 }
      groups.set(key, row)
    }
    row.calls++
    const t = record.tokens
    const total = t.input + t.cacheRead + t.cacheWrite + t.output
    row.totalTokens += total
    row.tokens.input += t.input
    row.tokens.cacheRead += t.cacheRead
    row.tokens.cacheWrite += t.cacheWrite
    row.tokens.output += t.output
    if (measured(record.costUsd)) row.measuredUsd = (row.measuredUsd ?? 0) + record.costUsd
    else {
      let price = priceCache.get(record.model)
      if (price === undefined && !priceCache.has(record.model)) {
        price = priceFor(record.model, prices)
        priceCache.set(record.model, price)
      }
      if (price) {
        row.estimatedUsd = (row.estimatedUsd ?? 0) + (
          (t.input * price.input) / 1_000_000
          + (t.cacheRead * price.cacheRead) / 1_000_000
          + (t.cacheWrite * price.cacheWrite) / 1_000_000
          + (t.output * price.output) / 1_000_000
        )
      } else row.unpricedTokens += total
    }
  }
  // Stream already deduplicated database rows directly. Hold only events with replay identities.
  for (const record of records) {
    if (!record.id) {
      add(record)
      continue
    }
    const key = JSON.stringify([record.source, record.session, record.id])
    const held = calls.get(key)
    if (!held) calls.set(key, { ...record, tokens: { ...record.tokens } })
    else {
      for (const field of fields) held.tokens[field] = Math.max(held.tokens[field], record.tokens[field])
      if (measured(record.costUsd)) held.costUsd = Math.max(held.costUsd ?? 0, record.costUsd)
    }
  }
  for (const record of calls.values()) add(record)
  for (const row of groups.values()) {
    const prompt = row.totalTokens - row.tokens.output
    if (prompt) row.cacheHitRate = row.tokens.cacheRead / prompt
  }
  return [...groups.values()].sort((a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key))
}
