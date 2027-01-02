// Token cost and totals for the Usage page. The page layout, the share formatting and the
// totals mirror T3 Code's usage page (https://github.com/pingdotgg/t3code, MIT License,
// Copyright (c) 2026 T3 Tools Inc.). Prices are a small static table, not LiteLLM's.
import { priceFor, processedTokens, tokenCost, type ModelPrice, type TokenTotals } from "@everyplace/ai-usage"
import type { UsageRange, UsageSnapshotRow, UsageSource } from "./usage-view.ts"
import { isUsageSnapshots, usageRanges, utcDay, windowDays } from "./usage-view.ts"

export type UsageProvider = "claude" | "codex"
export const PROVIDERS: Record<UsageProvider, { label: string; color: string; icon: string }> = {
  claude: { label: "Claude Code", color: "var(--accent-ink)", icon: "i-simple-icons-claude" },
  codex: { label: "Codex", color: "var(--ink)", icon: "i-simple-icons-openai" },
}
export const PROVIDER_ORDER = Object.keys(PROVIDERS) as UsageProvider[]

export { normalizeModel, MODEL_PRICES, priceFor, processedTokens, tokenCost, type ModelPrice, type TokenTotals } from "@everyplace/ai-usage"

const emptyTokens = (): TokenTotals => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })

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

const DAY = 86_400_000
const share = (value: number, total: number) => (total > 0 ? value / total : 0)

export function mergeUsage(source: UsageSource, options: MergeOptions): MergedUsage {
  const days = windowDays(options.range, options.now ?? Date.now())
  const hidden = options.hidden?.length ? new Set(options.hidden) : null
  const filterMachine = options.machineId
  const periods = new Map<string, PeriodTotals>(days.map(day => [day, { day, costUsd: 0, totalTokens: 0 }]))
  const sessionCounts: Partial<Record<UsageProvider, number>> = {}
  const byModel = new Map<string, ModelTotals>()
  const priceCache = new Map<string, ModelPrice | null>()
  const tokens = emptyTokens()
  const categoryCost = emptyTokens()
  let cacheSavingsUsd = 0
  let unpricedTokens = 0

  const visit = (row: UsageSnapshotRow, period: PeriodTotals) => {
    if (row.kind !== "session" && (row.kind !== "model" || !row.tokens)) return
    const provider = row.kind === "session" ? row.name : row.source
    if ((provider !== "claude" && provider !== "codex") || (hidden && hidden.has(provider))) return
    if (row.kind === "session") {
      sessionCounts[provider] = (sessionCounts[provider] ?? 0) + row.calls
      return
    }
    const rowTokens = row.tokens!
    let price = priceCache.get(row.name)
    if (price === undefined) {
      price = priceFor(row.name, options.prices)
      priceCache.set(row.name, price)
    }
    const cost = price ? tokenCost(rowTokens, price) : null
    const costUsd = cost ? cost.input + cost.cacheRead + cost.cacheWrite + cost.output : 0
    const total = processedTokens(rowTokens)
    const key = `${provider}:${row.name}`
    let entry = byModel.get(key)
    if (!entry) {
      entry = { provider, model: row.name, messages: 0, tokens: emptyTokens(), totalTokens: 0, costUsd: 0, priced: true, costShare: 0, tokenShare: 0 }
      byModel.set(key, entry)
    }
    entry.messages += row.calls
    entry.totalTokens += total
    entry.costUsd += costUsd
    entry.priced &&= !!price
    entry.tokens.input += rowTokens.input
    entry.tokens.cacheRead += rowTokens.cacheRead
    entry.tokens.cacheWrite += rowTokens.cacheWrite
    entry.tokens.output += rowTokens.output
    tokens.input += rowTokens.input
    tokens.cacheRead += rowTokens.cacheRead
    tokens.cacheWrite += rowTokens.cacheWrite
    tokens.output += rowTokens.output
    if (cost) {
      categoryCost.input += cost.input
      categoryCost.cacheRead += cost.cacheRead
      categoryCost.cacheWrite += cost.cacheWrite
      categoryCost.output += cost.output
    }
    if (price) cacheSavingsUsd += (rowTokens.cacheRead * (price.input - price.cacheRead)) / 1_000_000
    else unpricedTokens += total
    period.costUsd += costUsd
    period.totalTokens += total
  }

  if (isUsageSnapshots(source)) {
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (filterMachine && snapshot.machineId !== filterMachine) continue
      const period = periods.get(snapshot.day)
      if (!period) continue
      const rows = snapshot.rows
      for (let j = 0; j < rows.length; j++) visit(rows[j]!, period)
    }
  } else {
    for (let i = 0; i < source.length; i++) {
      const row = source[i]!
      if (filterMachine && row.machineId !== filterMachine) continue
      const period = periods.get(row.day)
      if (!period) continue
      visit(row, period)
    }
  }

  const totalTokens = processedTokens(tokens)
  const costUsd = categoryCost.input + categoryCost.cacheRead + categoryCost.cacheWrite + categoryCost.output
  const models = [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
  for (const model of models) {
    model.costShare = share(model.costUsd, costUsd)
    model.tokenShare = share(model.totalTokens, totalTokens)
  }
  const providers = PROVIDER_ORDER.filter(p => !hidden?.has(p)).map((provider): ProviderTotals => {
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

/** The period immediately before `options.range`, only when shared history covers all of it. */
export function previousUsage(source: UsageSource, options: MergeOptions): MergedUsage | undefined {
  if (options.range * 2 > Math.max(...usageRanges)) return undefined
  const todayMs = Date.parse(utcDay(options.now ?? Date.now()))
  const end = todayMs - options.range * DAY
  const first = utcDay(end - (options.range - 1) * DAY)
  const today = utcDay(todayMs)
  const hidden = options.hidden?.length ? new Set(options.hidden) : null
  const filterMachine = options.machineId
  const covered = new Set<string>()

  if (isUsageSnapshots(source)) {
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (snapshot.day <= first && snapshot.rows.length) covered.add(snapshot.machineId)
    }
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (snapshot.day < first || snapshot.day > today || (filterMachine && snapshot.machineId !== filterMachine) || covered.has(snapshot.machineId)) continue
      const rows = snapshot.rows
      for (let j = 0; j < rows.length; j++) {
        const row = rows[j]!
        const provider = row.kind === "session" ? row.name : row.kind === "model" ? row.source : undefined
        if ((provider === "claude" || provider === "codex") && (!hidden || !hidden.has(provider))) return undefined
      }
    }
  } else {
    for (let i = 0; i < source.length; i++) {
      const row = source[i]!
      if (row.day <= first) covered.add(row.machineId)
    }
    for (let i = 0; i < source.length; i++) {
      const row = source[i]!
      if (row.day < first || row.day > today || (filterMachine && row.machineId !== filterMachine) || covered.has(row.machineId)) continue
      const provider = row.kind === "session" ? row.name : row.kind === "model" ? row.source : undefined
      if ((provider === "claude" || provider === "codex") && (!hidden || !hidden.has(provider))) return undefined
    }
  }

  return mergeUsage(source, { ...options, now: end })
}

export type UsageGroup = "model" | "provider" | "computer" | "type"

/** Tokens of every day in the range for each model, provider, computer or token type. */
export function dailyTokens(source: UsageSource, group: UsageGroup, options: Pick<MergeOptions, "range" | "machineId" | "hidden" | "now">) {
  const days = new Map(windowDays(options.range, options.now ?? Date.now()).map((day, i) => [day, i]))
  const dayCount = days.size
  const hidden = options.hidden?.length ? new Set(options.hidden) : null
  const filterMachine = options.machineId
  const parts = new Map<string, number[]>()
  const add = (key: string, day: number, tokens: number) => {
    let part = parts.get(key)
    if (!part) parts.set(key, part = Array.from<number>({ length: dayCount }).fill(0))
    part[day]! += tokens
  }

  const visit = (row: UsageSnapshotRow, machineId: string, day: number) => {
    if (row.kind !== "model" || !row.tokens) return
    const provider = row.source
    if ((provider !== "claude" && provider !== "codex") || (hidden && hidden.has(provider))) return
    if (group === "type") {
      add("input", day, row.tokens.input)
      add("cacheRead", day, row.tokens.cacheRead)
      add("cacheWrite", day, row.tokens.cacheWrite)
      add("output", day, row.tokens.output)
    } else {
      add(group === "model" ? `${provider}:${row.name}` : group === "provider" ? provider : machineId, day, processedTokens(row.tokens))
    }
  }

  if (isUsageSnapshots(source)) {
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (filterMachine && snapshot.machineId !== filterMachine) continue
      const day = days.get(snapshot.day)
      if (day === undefined) continue
      const rows = snapshot.rows
      for (let j = 0; j < rows.length; j++) visit(rows[j]!, snapshot.machineId, day)
    }
  } else {
    for (let i = 0; i < source.length; i++) {
      const row = source[i]!
      if (filterMachine && row.machineId !== filterMachine) continue
      const day = days.get(row.day)
      if (day === undefined) continue
      visit(row, row.machineId, day)
    }
  }
  return parts
}

export interface MachineTotals {
  sessions: number
  costUsd: number
  totalTokens: number
}

export function mergeUsageByMachine(source: UsageSource, options: Omit<MergeOptions, "machineId">): Map<string, MachineTotals> {
  const inWindow = new Set(windowDays(options.range, options.now ?? Date.now()))
  const hidden = options.hidden?.length ? new Set(options.hidden) : null
  const priceCache = new Map<string, ModelPrice | null>()
  const totals = new Map<string, MachineTotals>()

  const visit = (row: UsageSnapshotRow, machineId: string, entry: MachineTotals | undefined): MachineTotals | undefined => {
    if (row.kind !== "session" && (row.kind !== "model" || !row.tokens)) return entry
    const provider = row.kind === "session" ? row.name : row.source
    if ((provider !== "claude" && provider !== "codex") || (hidden && hidden.has(provider))) return entry
    if (!entry) {
      entry = { sessions: 0, costUsd: 0, totalTokens: 0 }
      totals.set(machineId, entry)
    }
    if (row.kind === "session") {
      entry.sessions += row.calls
      return entry
    }
    let price = priceCache.get(row.name)
    if (price === undefined) {
      price = priceFor(row.name, options.prices)
      priceCache.set(row.name, price)
    }
    const cost = price ? tokenCost(row.tokens!, price) : null
    entry.totalTokens += processedTokens(row.tokens!)
    if (cost) entry.costUsd += cost.input + cost.cacheRead + cost.cacheWrite + cost.output
    return entry
  }

  if (isUsageSnapshots(source)) {
    for (let i = 0; i < source.length; i++) {
      const snapshot = source[i]!
      if (!inWindow.has(snapshot.day)) continue
      let entry = totals.get(snapshot.machineId)
      const rows = snapshot.rows
      for (let j = 0; j < rows.length; j++) entry = visit(rows[j]!, snapshot.machineId, entry)
    }
  } else {
    for (let i = 0; i < source.length; i++) {
      const row = source[i]!
      if (!inWindow.has(row.day)) continue
      visit(row, row.machineId, totals.get(row.machineId))
    }
  }

  return totals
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

const USD = new Intl.NumberFormat("en", { style: "currency", currency: "USD" })
export const formatUsd = (value: number) => USD.format(value)

/** A share below one step never reads 0%, and one short of the whole never reads 100%. */
export function formatShare(value: number, digits = 1) {
  const percent = value * 100
  const smallest = 10 ** -digits
  if (percent > 0 && percent < smallest) return `<${smallest.toFixed(digits)}%`
  const largest = 100 - smallest
  if (percent < 100 && percent > largest) return `>${largest.toFixed(digits)}%`
  return `${percent.toFixed(digits)}%`
}
