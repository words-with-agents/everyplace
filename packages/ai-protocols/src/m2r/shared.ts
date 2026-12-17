import type { Payload } from "../contract.ts"
import { isRecord, records } from "../fields.ts"

export function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** Messages counts cached tokens apart from `input_tokens`; Responses counts them inside it. */
export function messagesUsage(usage: unknown): Payload {
  const source = isRecord(usage) ? usage : {}
  const details = isRecord(source.input_tokens_details) ? source.input_tokens_details : {}
  const cached = count(details.cached_tokens)
  const result: Payload = {
    input_tokens: Math.max(0, count(source.input_tokens) - cached),
    output_tokens: count(source.output_tokens),
  }
  if (cached > 0) result.cache_read_input_tokens = cached
  return result
}

export function stopReason(reply: Payload, toolUse: boolean, refusal: boolean): string {
  if (reply.status === "incomplete") {
    const reason = isRecord(reply.incomplete_details) ? reply.incomplete_details.reason : undefined
    if (reason === "max_output_tokens") return "max_tokens"
    if (reason === "content_filter") return "refusal"
  }
  if (toolUse) return "tool_use"
  if (refusal) return "refusal"
  return "end_turn"
}

const errorTypes: Record<string, string> = {
  rate_limit_exceeded: "rate_limit_error",
  server_is_overloaded: "overloaded_error",
  invalid_prompt: "invalid_request_error",
  invalid_request_error: "invalid_request_error",
  authentication_error: "authentication_error",
  permission_error: "permission_error",
  not_found_error: "not_found_error",
}

/** Builds the Messages error body for a failed, cancelled or truncated Responses reply. */
export function errorPayload(error: unknown, fallback: string): Payload {
  const source = isRecord(error) ? error : {}
  const code = text(source.code) || text(source.type)
  return {
    type: "error",
    error: { type: Object.hasOwn(errorTypes, code) ? errorTypes[code] : "api_error", message: text(source.message) || code || fallback },
  }
}

export function reasoningText(item: Payload): string {
  const summary = records(item.summary ?? [], "summary").filter((part) => part.type === "summary_text").map((part) => text(part.text))
  if (summary.some(Boolean)) return summary.join("\n\n")
  return records(item.content ?? [], "content").filter((part) => part.type === "reasoning_text").map((part) => text(part.text)).join("\n\n")
}
