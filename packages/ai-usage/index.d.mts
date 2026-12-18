export interface TokenTotals { input: number; cacheRead: number; cacheWrite: number; output: number }
export type ModelPrice = TokenTotals
export const MODEL_PRICES: Record<string, ModelPrice>
export function normalizeModel(model: string): string
export function priceFor(model: string, overrides?: Record<string, ModelPrice>): ModelPrice | null
export function processedTokens(tokens: TokenTotals): number
export function tokenCost(tokens: TokenTotals, price: ModelPrice): TokenTotals
export function claudeTokens(usage: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number }): TokenTotals
export function codexTokens(usage: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number }): TokenTotals
export type Actor = "automation" | "delegated" | "human" | "unknown"
export type Dimension = "actor" | "project" | "run" | "pr" | "session" | "source" | "model"
export interface UsageRecord {
  id?: string
  session?: string | null
  run?: string | null
  project?: string | null
  pr?: string | null
  actor?: Actor | null
  source: string
  model: string
  tokens: TokenTotals
  costUsd?: number | null
}
export interface UsageTotal {
  key: string
  calls: number
  tokens: TokenTotals
  totalTokens: number
  cacheHitRate: number | null
  measuredUsd: number | null
  estimatedUsd: number | null
  unpricedTokens: number
}
export function aggregateUsage(records: Iterable<UsageRecord>, options?: {
  groupBy?: Dimension
  prices?: Record<string, ModelPrice>
}): UsageTotal[]
