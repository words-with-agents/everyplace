/**
 * Pi (`@earendil-works/pi-ai` 1.10) shapes as plain JSON. Type aliases rather
 * than interfaces, so every shape is assignable to `Payload`.
 */

export type PiJsonValue = null | boolean | number | string | readonly PiJsonValue[] | PiJsonObject
export type PiJsonObject = { [key: string]: PiJsonValue }

export type PiTextContent = { type: "text", text: string, textSignature?: string }

export type PiThinkingContent = {
  type: "thinking"
  thinking: string
  thinkingSignature?: string
  /** The thinking was redacted; `thinkingSignature` holds the opaque payload. */
  redacted?: boolean
}

export type PiImageContent = { type: "image", data: string, mimeType: string }

export type PiToolCall = {
  type: "toolCall"
  id: string
  name: string
  arguments: PiJsonObject
  thoughtSignature?: string
  namespace?: string
  /** Set when the arguments text was not a JSON object; `arguments` is then `{}`. */
  argumentsError?: string
}

export type PiUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h?: number
  reasoning?: number
  imageOutput?: number
  totalTokens: number
  cost: { input: number, output: number, cacheRead: number, cacheWrite: number, total: number, totalFromProvider?: boolean }
}

export type PiStopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred"

export type PiConstrainedSampling =
  | { type: "json_schema", strict: "prefer" | "require" }
  | { type: "grammar", variants: Partial<Record<"openai_lark" | "openai_regex", string>> }

export type PiTool = {
  name: string
  description: string
  parameters: object
  constrainedSampling?: false | PiConstrainedSampling
}

export type PiSystemMessage = {
  role: "system"
  content: string | PiTextContent[]
  sections?: Record<string, string | null>
  toolsAdded?: PiTool[]
  toolsRemoved?: Array<{ name: string }>
  timestamp: number
}

export type PiUserMessage = {
  role: "user"
  content: string | Array<PiTextContent | PiImageContent>
  timestamp: number
}

export type PiAssistantMessage = {
  role: "assistant"
  content: Array<PiTextContent | PiThinkingContent | PiToolCall>
  api: string
  provider: string
  model: string
  responseModel?: string
  responseId?: string
  providerThinkingLevel?: string
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
  diagnostics?: Array<{
    type: string
    timestamp: number
    error?: { name?: string, message: string, stack?: string, code?: string | number }
    details?: PiJsonObject
  }>
  usage: PiUsage
  stopReason: PiStopReason
  deferred?: {
    provider: string
    modelId: string
    api: string
    id: string
    expiresAt?: number
    pollAfterMs?: number
    data?: PiJsonValue
  }
  errorMessage?: string
  rawStopReason?: string
  endTurn?: boolean
  timestamp: number
  durationMs?: number
}

export type PiToolResultMessage = {
  role: "toolResult"
  toolCallId: string
  toolName: string
  content: Array<PiTextContent | PiImageContent>
  details?: PiJsonValue
  usage?: PiUsage
  nestedCalls?: {
    complete: boolean
    calls: Array<{
      id: string
      name: string
      arguments?: PiJsonObject
      argumentsBytes?: number
      status: "ok" | "error" | "unfinished"
      durationMs?: number
      error?: string
    }>
  }
  isError: boolean
  timestamp: number
  durationMs?: number
}

export type PiMessage = PiSystemMessage | PiUserMessage | PiAssistantMessage | PiToolResultMessage

/** A Pi `Context` plus the request settings Pi otherwise takes from the model and stream options. */
export type PiRequest = {
  systemPrompt?: string
  messages: PiMessage[]
  tools?: PiTool[]
  model?: string
  maxTokens?: number
  temperature?: number
}

export type PiResponse = PiAssistantMessage

export type PiStreamEvent =
  | { type: "start", partial: PiAssistantMessage }
  | { type: "text_start" | "thinking_start" | "toolcall_start", contentIndex: number, partial: PiAssistantMessage }
  | { type: "text_delta" | "thinking_delta" | "toolcall_delta", contentIndex: number, delta: string, partial: PiAssistantMessage }
  | { type: "text_end" | "thinking_end", contentIndex: number, content: string, partial: PiAssistantMessage }
  | { type: "toolcall_end", contentIndex: number, toolCall: PiToolCall, partial: PiAssistantMessage }
  | { type: "done", reason: "stop" | "length" | "toolUse" | "deferred", message: PiAssistantMessage }
  | { type: "error", reason: "aborted" | "error", error: PiAssistantMessage }
