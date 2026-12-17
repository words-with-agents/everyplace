import type { Usage } from "../usage.ts"
import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord } from "../fields.ts"

export { emptyUsage, mergeUsage as mergeMessagesUsage } from "../usage.ts"
export { isRecord, records, reportUnknown } from "../fields.ts"
export { REDACTED_PREFIX } from "../r2m/shared.ts"

// Tool use ids this package invents when Gemini sends a call without one.
// fromMessagesRequest leaves them out again, so Gemini matches the response
// by name and order, as it did before.
export const GENERATED_ID_PREFIX = "toolu_gemini_"

export function generatedId(): string {
  return GENERATED_ID_PREFIX + crypto.randomUUID().replace(/-/g, "")
}

// Messages tool use ids must match ^[a-zA-Z0-9_-]+$.
export function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_")
}

export function stripModelPrefix(model: unknown): string | undefined {
  return typeof model === "string" && model ? model.replace(/^models\//, "") : undefined
}

export type StopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal"

// Finish reasons that mean the model produced nothing usable become a
// Messages error instead of a stop reason.
const ERROR_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE",
  "MALFORMED_RESPONSE", "NO_IMAGE",
])
const REFUSAL_REASONS = new Set([
  "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION", "IMAGE_OTHER", "LANGUAGE",
])

export type Finish = { stop: StopReason } | { error: Payload }

export function finishFromGemini(reason: unknown, message: unknown, hasToolUse: boolean, path: string, options: TranslateOptions): Finish {
  if (reason === "STOP" || reason === undefined || reason === null || reason === "FINISH_REASON_UNSPECIFIED") return { stop: hasToolUse ? "tool_use" : "end_turn" }
  if (reason === "MAX_TOKENS") return { stop: "max_tokens" }
  if (typeof reason === "string" && REFUSAL_REASONS.has(reason)) return { stop: "refusal" }
  if (typeof reason === "string" && ERROR_REASONS.has(reason)) {
    const detail = typeof message === "string" && message ? `: ${message}` : ""
    return { error: { type: "error", error: { type: "api_error", message: `Gemini finished with ${reason}${detail}` } } }
  }
  options.onDropped?.(path)
  return { stop: hasToolUse ? "tool_use" : "end_turn" }
}

export function finishToGemini(stopReason: unknown, options: TranslateOptions): string {
  switch (stopReason) {
    case undefined:
    case null:
    case "end_turn":
    case "tool_use":
    case "stop_sequence":
      return "STOP"
    case "max_tokens":
    case "model_context_window_exceeded":
      return "MAX_TOKENS"
    case "refusal":
      return "SAFETY"
    case "pause_turn":
      // Only server tools pause a turn, and fromMessagesRequest rejects them.
      throw new UnsupportedFeatureError("stop_reason")
    default:
      options.onDropped?.("stop_reason")
      return "STOP"
  }
}

// Gemini counts cached tokens inside promptTokenCount and thoughts apart from
// candidatesTokenCount; Messages counts cache reads apart from input_tokens
// and thinking inside output_tokens.
export function usageFromGemini(raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return undefined
  const number = (key: string) => (typeof raw[key] === "number" ? raw[key] : 0)
  const cached = number("cachedContentTokenCount")
  const prompt = number("promptTokenCount") + number("toolUsePromptTokenCount")
  return { input: Math.max(prompt - cached, 0), output: number("candidatesTokenCount") + number("thoughtsTokenCount"), cacheCreation: 0, cacheRead: cached }
}

export function messagesUsage(usage: Usage): Payload {
  return { input_tokens: usage.input, output_tokens: usage.output, cache_read_input_tokens: usage.cacheRead }
}

export function geminiUsage(usage: Usage): Payload {
  const prompt = usage.input + usage.cacheCreation + usage.cacheRead
  const out: Payload = { promptTokenCount: prompt, candidatesTokenCount: usage.output, totalTokenCount: prompt + usage.output }
  if (usage.cacheRead) out.cachedContentTokenCount = usage.cacheRead
  return out
}

const STATUS_TO_TYPE: Record<string, string> = {
  INVALID_ARGUMENT: "invalid_request_error",
  FAILED_PRECONDITION: "invalid_request_error",
  OUT_OF_RANGE: "invalid_request_error",
  UNAUTHENTICATED: "authentication_error",
  PERMISSION_DENIED: "permission_error",
  NOT_FOUND: "not_found_error",
  RESOURCE_EXHAUSTED: "rate_limit_error",
  UNAVAILABLE: "overloaded_error",
  DEADLINE_EXCEEDED: "timeout_error",
}
const TYPE_TO_STATUS: Record<string, [number, string]> = {
  invalid_request_error: [400, "INVALID_ARGUMENT"],
  authentication_error: [401, "UNAUTHENTICATED"],
  billing_error: [403, "PERMISSION_DENIED"],
  permission_error: [403, "PERMISSION_DENIED"],
  not_found_error: [404, "NOT_FOUND"],
  request_too_large: [413, "INVALID_ARGUMENT"],
  rate_limit_error: [429, "RESOURCE_EXHAUSTED"],
  timeout_error: [504, "DEADLINE_EXCEEDED"],
  overloaded_error: [503, "UNAVAILABLE"],
}

// Gemini error body: { error: { code, message, status } }.
export function messagesError(raw: unknown): Payload {
  const error = isRecord(raw) ? raw : {}
  const type = typeof error.status === "string" && Object.hasOwn(STATUS_TO_TYPE, error.status) ? STATUS_TO_TYPE[error.status] : undefined
  return { type: "error", error: { type: type ?? "api_error", message: typeof error.message === "string" ? error.message : "Gemini request failed" } }
}

export function geminiError(raw: unknown): Payload {
  const error = isRecord(raw) ? raw : {}
  const [code, status] = (typeof error.type === "string" && Object.hasOwn(TYPE_TO_STATUS, error.type) ? TYPE_TO_STATUS[error.type] : undefined) ?? [500, "INTERNAL"]
  return { error: { code, message: typeof error.message === "string" ? error.message : "Messages request failed", status } }
}
