import type { Payload } from "./contract.ts"
import { decodeEvents, toEventStream } from "./sse.ts"
import type { DecodeOptions, EventStreamSource } from "./sse.ts"

export { TruncatedStreamError } from "./sse.ts"
export type { DecodeOptions, EventStreamSource } from "./sse.ts"

/** Anthropic Messages API shapes. Fields this package does not model pass through as `unknown`. */

export interface MessagesCacheControl {
  type: "ephemeral"
  ttl?: "5m" | "1h"
}

export interface MessagesTextBlock {
  type: "text"
  text: string
  cache_control?: MessagesCacheControl
  citations?: unknown[] | null
}

export interface MessagesImageBlock {
  type: "image"
  source: { type: "base64", media_type: string, data: string } | { type: "url", url: string }
  cache_control?: MessagesCacheControl
}

export interface MessagesDocumentBlock {
  type: "document"
  source: Record<string, unknown>
  title?: string
  context?: string
  cache_control?: MessagesCacheControl
}

export interface MessagesToolUseBlock {
  type: "tool_use"
  id: string
  name: string
  input: Record<string, unknown>
  cache_control?: MessagesCacheControl
}

export interface MessagesToolResultBlock {
  type: "tool_result"
  tool_use_id: string
  content?: string | Array<MessagesTextBlock | MessagesImageBlock | MessagesDocumentBlock>
  is_error?: boolean
  cache_control?: MessagesCacheControl
}

export interface MessagesThinkingBlock {
  type: "thinking"
  thinking: string
  signature: string
}

export interface MessagesRedactedThinkingBlock {
  type: "redacted_thinking"
  data: string
}

export type MessagesContentBlock =
  | MessagesTextBlock
  | MessagesImageBlock
  | MessagesDocumentBlock
  | MessagesToolUseBlock
  | MessagesToolResultBlock
  | MessagesThinkingBlock
  | MessagesRedactedThinkingBlock

export type MessagesResponseBlock = MessagesTextBlock | MessagesToolUseBlock | MessagesThinkingBlock | MessagesRedactedThinkingBlock

export interface MessagesMessage {
  role: "user" | "assistant"
  content: string | MessagesContentBlock[]
}

export interface MessagesTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
  strict?: boolean
  cache_control?: MessagesCacheControl
}

export type MessagesToolChoice =
  | { type: "auto" | "any" | "none", disable_parallel_tool_use?: boolean }
  | { type: "tool", name: string, disable_parallel_tool_use?: boolean }

export interface MessagesRequest {
  [field: string]: unknown
  model: string
  max_tokens: number
  messages: MessagesMessage[]
  system?: string | MessagesTextBlock[]
  tools?: MessagesTool[]
  tool_choice?: MessagesToolChoice
  temperature?: number
  top_p?: number
  top_k?: number
  stop_sequences?: string[]
  stream?: boolean
  metadata?: { user_id?: string }
  output_config?: {
    effort?: "low" | "medium" | "high" | "xhigh" | "max"
    format?: { type: "json_schema", schema: Record<string, unknown> }
  }
  thinking?: { type: "enabled", budget_tokens: number } | { type: "disabled" } | { type: "adaptive" }
}

export type MessagesStopReason = "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | "pause_turn" | "refusal" | "model_context_window_exceeded"

export interface MessagesUsage {
  input_tokens: number
  output_tokens: number
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
}

export interface MessagesResponse {
  [field: string]: unknown
  id: string
  type: "message"
  role: "assistant"
  model: string
  content: MessagesResponseBlock[]
  stop_reason: MessagesStopReason | null
  stop_sequence: string | null
  usage: MessagesUsage
}

export type MessagesError = {
  type: "error"
  error: { type: string, message: string }
}

export type MessagesContentDelta =
  | { type: "text_delta", text: string }
  | { type: "input_json_delta", partial_json: string }
  | { type: "thinking_delta", thinking: string }
  | { type: "signature_delta", signature: string }
  | { type: "citations_delta", citation: unknown }

export type MessagesStreamEvent =
  | { type: "message_start", message: MessagesResponse }
  | { type: "content_block_start", index: number, content_block: MessagesResponseBlock }
  | { type: "content_block_delta", index: number, delta: MessagesContentDelta }
  | { type: "content_block_stop", index: number }
  | { type: "message_delta", delta: { stop_reason: MessagesStopReason | null, stop_sequence: string | null }, usage: Partial<MessagesUsage> }
  | { type: "message_stop" }
  | { type: "ping" }
  | MessagesError

/** Reads a Messages event stream body, such as `fetch().body`, into events. */
export function readMessagesStream(body: EventStreamSource, options?: DecodeOptions): AsyncGenerator<MessagesStreamEvent> {
  return decodeEvents("messages", body, options) as AsyncGenerator<MessagesStreamEvent>
}

/** Writes Messages events as a `text/event-stream` body. */
export function writeMessagesStream(events: AsyncIterable<MessagesStreamEvent>): ReadableStream<Uint8Array> {
  return toEventStream(events as AsyncIterable<Payload>)
}
