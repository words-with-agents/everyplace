import { isRecord } from "./fields.ts"

export interface Usage {
  input: number
  output: number
  cacheCreation: number
  cacheRead: number
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 }
}

// Messages reports usage in message_start and again, cumulatively, in
// message_delta, so later values replace earlier ones.
export function mergeUsage(usage: Usage, raw: unknown): void {
  if (!isRecord(raw)) return
  if (typeof raw.input_tokens === "number") usage.input = raw.input_tokens
  if (typeof raw.output_tokens === "number") usage.output = raw.output_tokens
  if (typeof raw.cache_creation_input_tokens === "number") usage.cacheCreation = raw.cache_creation_input_tokens
  if (typeof raw.cache_read_input_tokens === "number") usage.cacheRead = raw.cache_read_input_tokens
}
