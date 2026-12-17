import type { Payload } from "./contract.ts"
import { decodeEvents, toEventStream } from "./sse.ts"
import type { DecodeOptions, EventStreamSource } from "./sse.ts"

export { TruncatedStreamError } from "./sse.ts"
export type { DecodeOptions, EventStreamSource } from "./sse.ts"

/** OpenAI Responses API shapes. Fields this package does not model pass through as `unknown`. */

export interface ResponsesInputText {
  type: "input_text"
  text: string
}

export interface ResponsesInputImage {
  type: "input_image"
  image_url?: string
  file_id?: string
  detail?: "low" | "high" | "auto"
}

export interface ResponsesInputFile {
  type: "input_file"
  file_id?: string
  file_data?: string
  file_url?: string
  filename?: string
}

export interface ResponsesOutputText {
  type: "output_text"
  text: string
  annotations?: unknown[]
}

export interface ResponsesRefusal {
  type: "refusal"
  refusal: string
}

export type ResponsesInputContent = ResponsesInputText | ResponsesInputImage | ResponsesInputFile

export interface ResponsesInputMessage {
  type?: "message"
  role: "user" | "system" | "developer" | "assistant"
  content: string | Array<ResponsesInputContent | ResponsesOutputText | ResponsesRefusal>
  id?: string
  status?: ResponsesItemStatus
}

export type ResponsesItemStatus = "in_progress" | "completed" | "incomplete"

export interface ResponsesOutputMessage {
  type: "message"
  id: string
  role: "assistant"
  status: ResponsesItemStatus
  content: Array<ResponsesOutputText | ResponsesRefusal>
}

export interface ResponsesFunctionCall {
  type: "function_call"
  id?: string
  call_id: string
  name: string
  arguments: string
  status?: ResponsesItemStatus
}

export interface ResponsesFunctionCallOutput {
  type: "function_call_output"
  call_id: string
  output: string | ResponsesInputContent[]
  id?: string
  status?: ResponsesItemStatus
}

export interface ResponsesReasoning {
  type: "reasoning"
  id?: string
  summary: Array<{ type: "summary_text", text: string }>
  encrypted_content?: string | null
  status?: ResponsesItemStatus
}

export type ResponsesInputItem = ResponsesInputMessage | ResponsesOutputMessage | ResponsesFunctionCall | ResponsesFunctionCallOutput | ResponsesReasoning

export type ResponsesOutputItem = ResponsesOutputMessage | ResponsesFunctionCall | ResponsesReasoning

export interface ResponsesFunctionTool {
  type: "function"
  name: string
  description?: string | null
  parameters?: Record<string, unknown> | null
  strict?: boolean | null
}

export type ResponsesToolChoice = "auto" | "none" | "required" | { type: "function", name: string }

export interface ResponsesRequest {
  [field: string]: unknown
  model: string
  input: string | ResponsesInputItem[]
  instructions?: string | null
  max_output_tokens?: number | null
  tools?: ResponsesFunctionTool[]
  tool_choice?: ResponsesToolChoice
  parallel_tool_calls?: boolean | null
  temperature?: number | null
  top_p?: number | null
  stream?: boolean | null
  store?: boolean | null
  reasoning?: { effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | null, summary?: "auto" | "concise" | "detailed" | null } | null
  include?: string[] | null
  metadata?: Record<string, string> | null
}

export interface ResponsesUsage {
  input_tokens: number
  output_tokens: number
  total_tokens: number
  input_tokens_details?: { cached_tokens: number }
  output_tokens_details?: { reasoning_tokens: number }
}

export type ResponsesStatus = "completed" | "failed" | "in_progress" | "incomplete" | "cancelled" | "queued"

export interface ResponsesResponse {
  [field: string]: unknown
  id: string
  object: "response"
  created_at: number
  model: string
  status: ResponsesStatus
  output: ResponsesOutputItem[]
  usage?: ResponsesUsage | null
  incomplete_details?: { reason: "max_output_tokens" | "content_filter" } | null
  error?: { code: string, message: string } | null
}

interface Sequenced {
  sequence_number: number
}

interface ItemDelta extends Sequenced {
  item_id: string
  output_index: number
}

interface ContentDelta extends ItemDelta {
  content_index: number
}

export type ResponsesStreamEvent =
  | (Sequenced & { type: "response.created" | "response.in_progress" | "response.completed" | "response.failed" | "response.incomplete", response: ResponsesResponse })
  | (Sequenced & { type: "response.output_item.added" | "response.output_item.done", output_index: number, item: ResponsesOutputItem })
  | (ContentDelta & { type: "response.content_part.added" | "response.content_part.done", part: ResponsesOutputText | ResponsesRefusal })
  | (ContentDelta & { type: "response.output_text.delta", delta: string })
  | (ContentDelta & { type: "response.output_text.done", text: string })
  | (ContentDelta & { type: "response.refusal.delta", delta: string })
  | (ContentDelta & { type: "response.refusal.done", refusal: string })
  | (ItemDelta & { type: "response.function_call_arguments.delta", delta: string })
  | (ItemDelta & { type: "response.function_call_arguments.done", arguments: string })
  | (ItemDelta & { type: "response.reasoning_summary_part.added" | "response.reasoning_summary_part.done", summary_index: number, part: { type: "summary_text", text: string } })
  | (ItemDelta & { type: "response.reasoning_summary_text.delta", summary_index: number, delta: string })
  | (ItemDelta & { type: "response.reasoning_summary_text.done", summary_index: number, text: string })
  | (Sequenced & { type: "error", code: string | null, message: string, param: string | null })

/** Reads a Responses event stream body, such as `fetch().body`, into events. */
export function readResponsesStream(body: EventStreamSource, options?: DecodeOptions): AsyncGenerator<ResponsesStreamEvent> {
  return decodeEvents("responses", body, options) as AsyncGenerator<ResponsesStreamEvent>
}

/** Writes Responses events as a `text/event-stream` body. */
export function writeResponsesStream(events: AsyncIterable<ResponsesStreamEvent>): ReadableStream<Uint8Array> {
  return toEventStream(events as AsyncIterable<Payload>)
}
