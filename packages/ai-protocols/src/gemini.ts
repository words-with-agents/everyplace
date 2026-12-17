import type { Payload } from "./contract.ts"
import { decodeEvents, toEventStream, type DecodeOptions, type EventStreamSource } from "./sse.ts"

export { TruncatedStreamError } from "./sse.ts"
export type { DecodeOptions, EventStreamSource } from "./sse.ts"

/** Reads streamGenerateContent?alt=sse, including usage sent after the last candidate. */
export function readGeminiStream(body: EventStreamSource, options?: DecodeOptions): AsyncGenerator<GeminiStreamEvent> {
  return decodeEvents("gemini", body, options) as AsyncGenerator<GeminiStreamEvent>
}

/** Writes one GenerateContentResponse per data field. */
export function writeGeminiStream(events: AsyncIterable<GeminiStreamEvent>): ReadableStream<Uint8Array> {
  return toEventStream(events as AsyncIterable<Payload>)
}

export interface GeminiBlob {
  mimeType: string
  data: string
  displayName?: string
}

export interface GeminiFileData {
  mimeType?: string
  fileUri: string
  displayName?: string
}

export interface GeminiFunctionCall {
  id?: string
  name: string
  args?: Record<string, unknown>
}

export interface GeminiFunctionResponse {
  id?: string
  name: string
  response: Record<string, unknown>
  parts?: Array<{ inlineData?: GeminiBlob, fileData?: GeminiFileData }>
  willContinue?: boolean
  scheduling?: string
}

export interface GeminiPart {
  [field: string]: unknown
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: GeminiBlob
  fileData?: GeminiFileData
  functionCall?: GeminiFunctionCall
  functionResponse?: GeminiFunctionResponse
}

export interface GeminiContent {
  role?: "user" | "model"
  parts: GeminiPart[]
}

export interface GeminiFunctionDeclaration {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  parametersJsonSchema?: unknown
  response?: Record<string, unknown>
  responseJsonSchema?: unknown
  behavior?: "UNSPECIFIED" | "BLOCKING" | "NON_BLOCKING"
}

export interface GeminiTool {
  [field: string]: unknown
  functionDeclarations?: GeminiFunctionDeclaration[]
}

export interface GeminiToolConfig {
  [field: string]: unknown
  functionCallingConfig?: {
    mode?: "MODE_UNSPECIFIED" | "AUTO" | "ANY" | "NONE" | "VALIDATED"
    allowedFunctionNames?: string[]
  }
}

export interface GeminiThinkingConfig {
  includeThoughts?: boolean
  thinkingBudget?: number
  thinkingLevel?: "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH"
}

export interface GeminiGenerationConfig {
  [field: string]: unknown
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  stopSequences?: string[]
  candidateCount?: number
  responseMimeType?: string
  responseSchema?: Record<string, unknown>
  responseJsonSchema?: unknown
  responseModalities?: string[]
  thinkingConfig?: GeminiThinkingConfig
}

/** Body of `models/{model}:generateContent`, with the model from the URL as an optional field. */
export interface GeminiRequest {
  [field: string]: unknown
  model?: string
  contents: GeminiContent[]
  systemInstruction?: GeminiContent | string
  generationConfig?: GeminiGenerationConfig
  tools?: GeminiTool[]
  toolConfig?: GeminiToolConfig
  safetySettings?: Array<Record<string, unknown>>
  cachedContent?: string
}

export type GeminiFinishReason =
  | "FINISH_REASON_UNSPECIFIED" | "STOP" | "MAX_TOKENS" | "SAFETY" | "RECITATION" | "LANGUAGE" | "OTHER" | "BLOCKLIST"
  | "PROHIBITED_CONTENT" | "SPII" | "MALFORMED_FUNCTION_CALL" | "IMAGE_SAFETY" | "IMAGE_PROHIBITED_CONTENT" | "IMAGE_OTHER"
  | "NO_IMAGE" | "IMAGE_RECITATION" | "UNEXPECTED_TOOL_CALL" | "TOO_MANY_TOOL_CALLS" | "MISSING_THOUGHT_SIGNATURE"
  | "MALFORMED_RESPONSE" | (string & {})

export interface GeminiCandidate {
  [field: string]: unknown
  content?: GeminiContent
  finishReason?: GeminiFinishReason
  finishMessage?: string
  index?: number
}

export interface GeminiUsageMetadata {
  [field: string]: unknown
  promptTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  cachedContentTokenCount?: number
  toolUsePromptTokenCount?: number
  totalTokenCount?: number
}

export interface GeminiErrorBody {
  [field: string]: unknown
  error: { code: number, message: string, status: string, details?: unknown[] }
}

export interface GeminiGenerateContentResponse {
  [field: string]: unknown
  candidates?: GeminiCandidate[]
  promptFeedback?: { blockReason?: string, safetyRatings?: unknown[] }
  usageMetadata?: GeminiUsageMetadata
  modelVersion?: string
  responseId?: string
}

export type GeminiResponse = GeminiGenerateContentResponse | GeminiErrorBody

/** One decoded chunk of `streamGenerateContent?alt=sse`: a partial response, or an error body. */
export type GeminiStreamEvent = GeminiGenerateContentResponse | GeminiErrorBody
