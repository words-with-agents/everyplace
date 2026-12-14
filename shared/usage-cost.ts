// Token cost and totals for the Usage page. The page layout, the share formatting and the
// totals mirror T3 Code's usage page (https://github.com/pingdotgg/t3code, MIT License,
// Copyright (c) 2025 T3 Tools Inc.). Prices are a small static table, not LiteLLM's.
import type { UsageRow, UsageRange } from "./usage-view.ts"
import { windowDays } from "./usage-view.ts"

export type UsageProvider = "claude" | "codex"
export const PROVIDERS: Record<UsageProvider, { label: string; color: string; icon: string }> = {
  claude: { label: "Claude Code", color: "#d97757", icon: "i-simple-icons-claude" },
  codex: { label: "Codex", color: "#8b8b8b", icon: "i-simple-icons-openai" },
}
export const PROVIDER_ORDER = Object.keys(PROVIDERS) as UsageProvider[]

/** USD per million tokens. */
export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}
const anthropic = (input: number, output: number): ModelPrice => ({ input, output, cacheRead: input * 0.1, cacheWrite: input * 1.25 })
const openai = (input: number, cached: number, output: number): ModelPrice => ({ input, output, cacheRead: cached, cacheWrite: input })

// Longest matching prefix wins, so "gpt-5.1-codex-mini" beats "gpt-5.1".
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-opus-4-5": anthropic(5, 25),
  "claude-opus-4-1": anthropic(15, 75),
  "claude-opus-4": anthropic(15, 75),
  "claude-sonnet-4": anthropic(3, 15),
  "claude-3-7-sonnet": anthropic(3, 15),
  "claude-haiku-4-5": anthropic(1, 5),
  "claude-3-5-haiku": anthropic(0.8, 4),
  "gpt-5": openai(1.25, 0.125, 10),
  "gpt-5-mini": openai(0.25, 0.025, 2),
  "gpt-5-nano": openai(0.05, 0.005, 0.4),
  "gpt-5.1": openai(1.25, 0.125, 10),
  "gpt-5.1-codex-mini": openai(0.25, 0.025, 2),
  "gpt-5.2": openai(1.75, 0.175, 14),
}

export function priceFor(model: string, overrides: Record<string, ModelPrice> = {}): ModelPrice | null {
  if (overrides[model]) return overrides[model]
  const name = model.toLowerCase()
  const key = Object.keys(MODEL_PRICES).filter(prefix => name.startsWith(prefix)).sort((a, b) => b.length - a.length)[0]
  return key ? MODEL_PRICES[key]! : null
}

export interface TokenTotals {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}
const emptyTokens = (): TokenTotals => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
export const processedTokens = (t: TokenTotals) => t.input + t.cacheRead + t.cacheWrite + t.output

export function tokenCost(tokens: TokenTotals, price: ModelPrice): TokenTotals {
  const cost = (count: number, rate: number) => (count * rate) / 1_000_000
  return { input: cost(tokens.input, price.input), cacheRead: cost(tokens.cacheRead, price.cacheRead), cacheWrite: cost(tokens.cacheWrite, price.cacheWrite), output: cost(tokens.output, price.output) }
}

export interface ModelTotals {
  provider: UsageProvider
  model: string
  messages: number
  tokens: TokenTotals
  totalTokens: number
  costUsd: number
  priced: boolean
  costShare: number
  tokenShare: number
}
export interface ProviderTotals {
  provider: UsageProvider
  sessions: number
  costUsd: number
  totalTokens: number
  costShare: number
  tokenShare: number
}
export interface PeriodTotals {
  day: string
  costUsd: number
  totalTokens: number
  byProvider: Partial<Record<UsageProvider, { costUsd: number; totalTokens: number }>>
}
export interface MergedUsage {
  days: PeriodTotals[]
  sessions: number
  costUsd: number
  totalTokens: number
  tokens: TokenTotals
  categoryCost: TokenTotals
  cacheSavingsUsd: number
  unpricedShare: number
  providers: ProviderTotals[]
  models: ModelTotals[]
  empty: boolean
}

export interface MergeOptions {
  range: UsageRange
  machineId?: string
  hidden?: readonly UsageProvider[]
  prices?: Record<string, ModelPrice>
  now?: number
}

const share = (value: number, total: number) => (total > 0 ? value / total : 0)

export function mergeUsage(rows: UsageRow[], options: MergeOptions): MergedUsage {
  const days = windowDays(options.range, options.now ?? Date.now())
  const inWindow = new Set(days)
  const hidden = new Set(options.hidden ?? [])
  const picked = rows.filter(row => inWindow.has(row.day) && (!options.machineId || row.machineId === options.machineId))
  const periods = new Map<string, PeriodTotals>(days.map(day => [day, { day, costUsd: 0, totalTokens: 0, byProvider: {} }]))
  const sessionCounts: Partial<Record<UsageProvider, number>> = {}
  const byModel = new Map<string, ModelTotals>()
  const tokens = emptyTokens()
  const categoryCost = emptyTokens()
  let cacheSavingsUsd = 0
  let unpricedTokens = 0

  for (const row of picked) {
    const provider = row.kind === "session" ? row.name : row.source
    if (provider !== "claude" && provider !== "codex" || hidden.has(provider)) continue
    if (row.kind === "session") sessionCounts[provider] = (sessionCounts[provider] ?? 0) + row.calls
    if (row.kind !== "model" || !row.tokens) continue
    const price = priceFor(row.name, options.prices)
    const cost = price ? tokenCost(row.tokens, price) : null
    const costUsd = cost ? cost.input + cost.cacheRead + cost.cacheWrite + cost.output : 0
    const total = processedTokens(row.tokens)
    const key = `${provider}:${row.name}`
    const entry = byModel.get(key) ?? { provider, model: row.name, messages: 0, tokens: emptyTokens(), totalTokens: 0, costUsd: 0, priced: true, costShare: 0, tokenShare: 0 }
    entry.messages += row.calls
    entry.totalTokens += total
    entry.costUsd += costUsd
    entry.priced &&= !!price
    for (const field of Object.keys(tokens) as (keyof TokenTotals)[]) {
      entry.tokens[field] += row.tokens[field]
      tokens[field] += row.tokens[field]
      if (cost) categoryCost[field] += cost[field]
    }
    byModel.set(key, entry)
    if (price) cacheSavingsUsd += (row.tokens.cacheRead * (price.input - price.cacheRead)) / 1_000_000
    else unpricedTokens += total
    const period = periods.get(row.day)!
    const slot = (period.byProvider[provider] ??= { costUsd: 0, totalTokens: 0 })
    slot.costUsd += costUsd
    slot.totalTokens += total
    period.costUsd += costUsd
    period.totalTokens += total
  }

  const totalTokens = processedTokens(tokens)
  const costUsd = categoryCost.input + categoryCost.cacheRead + categoryCost.cacheWrite + categoryCost.output
  const models = [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
  for (const model of models) {
    model.costShare = share(model.costUsd, costUsd)
    model.tokenShare = share(model.totalTokens, totalTokens)
  }
  const providers = PROVIDER_ORDER.filter(p => !hidden.has(p)).map((provider): ProviderTotals => {
    const own = models.filter(m => m.provider === provider)
    const providerCost = own.reduce((sum, m) => sum + m.costUsd, 0)
    const providerTokens = own.reduce((sum, m) => sum + m.totalTokens, 0)
    return { provider, sessions: sessionCounts[provider] ?? 0, costUsd: providerCost, totalTokens: providerTokens, costShare: share(providerCost, costUsd), tokenShare: share(providerTokens, totalTokens) }
  }).filter(p => p.totalTokens > 0 || p.sessions > 0)
  return {
    days: [...periods.values()],
    sessions: providers.reduce((sum, p) => sum + p.sessions, 0),
    costUsd, totalTokens, tokens, categoryCost, cacheSavingsUsd,
    unpricedShare: share(unpricedTokens, totalTokens),
    providers: providers.sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens),
    models,
    empty: models.length === 0 && providers.length === 0,
  }
}

const SUFFIXES = ["K", "M", "B", "T"]
const trim = (value: number) => (Math.abs(value) >= 100 ? Math.round(value) : Math.round(value * 10) / 10).toString()

export function formatTokens(value: number) {
  if (Math.abs(Math.round(value)) < 1e3) return Math.round(value).toLocaleString("en")
  let scaled = value / 1e3
  let unit = 0
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(Number(trim(scaled))) >= 1e3 && unit < SUFFIXES.length - 1) {
    scaled /= 1e3
    unit += 1
  }
  return `${trim(scaled)}${SUFFIXES[unit]}`
}

export const formatUsd = (value: number) => new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(value)

/** A share below one step never reads 0%, and one short of the whole never reads 100%. */
export function formatShare(value: number, digits = 1) {
  const percent = value * 100
  const smallest = 10 ** -digits
  if (percent > 0 && percent < smallest) return `<${smallest.toFixed(digits)}%`
  const largest = 100 - smallest
  if (percent < 100 && percent > largest) return `>${largest.toFixed(digits)}%`
  return `${percent.toFixed(digits)}%`
}
