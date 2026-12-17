import type { Usage } from "../usage.ts"
import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord } from "../fields.ts"

// Responses has no redacted reasoning item, so a Messages redacted_thinking
// block travels as a reasoning item whose encrypted_content carries this
// prefix, and request() turns it back into redacted_thinking.
export const REDACTED_PREFIX = "claude-redacted-thinking:"

export { emptyUsage, mergeUsage } from "../usage.ts"

// Messages counts cached prompt tokens apart from input_tokens; Responses
// counts them inside input_tokens and repeats the cache reads as cached_tokens.
export function responsesUsage(usage: Usage): Payload {
  const input = usage.input + usage.cacheCreation + usage.cacheRead
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage.cacheRead },
    output_tokens: usage.output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + usage.output,
  }
}

export interface Finish {
  status: "completed" | "incomplete"
  incompleteDetails: Payload | null
}

export function finish(stopReason: unknown, options: TranslateOptions): Finish {
  switch (stopReason) {
    case undefined:
    case null:
    case "end_turn":
    case "tool_use":
    case "stop_sequence":
      return { status: "completed", incompleteDetails: null }
    case "max_tokens":
    case "model_context_window_exceeded":
      return { status: "incomplete", incompleteDetails: { reason: "max_output_tokens" } }
    case "refusal":
      return { status: "incomplete", incompleteDetails: { reason: "content_filter" } }
    case "pause_turn":
      // Only server tools pause a turn, and request() rejects them.
      throw new UnsupportedFeatureError("stop_reason")
    default:
      options.onDropped?.("stop_reason")
      return { status: "completed", incompleteDetails: null }
  }
}

export function idCore(messageId: string): string {
  return messageId.replace(/^msg_/, "")
}

export function responseObject(fields: {
  id: string
  model: unknown
  createdAt: number
  status: string
  output: Payload[]
  usage: Payload | null
  incompleteDetails?: Payload | null
  error?: Payload | null
}): Payload {
  return {
    id: fields.id,
    object: "response",
    created_at: fields.createdAt,
    status: fields.status,
    error: fields.error ?? null,
    incomplete_details: fields.incompleteDetails ?? null,
    model: typeof fields.model === "string" ? fields.model : "",
    output: fields.output,
    usage: fields.usage,
  }
}

export function now(): number {
  return Math.floor(Date.now() / 1000)
}

export function errorObject(raw: unknown): Payload {
  const error = isRecord(raw) ? raw : {}
  return {
    code: typeof error.type === "string" ? error.type : "server_error",
    message: typeof error.message === "string" ? error.message : "Messages request failed",
  }
}
