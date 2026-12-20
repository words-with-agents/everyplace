import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { blocksToModelParts, partsToBlocks } from "./parts.ts"
import {
  emptyUsage, finishFromGemini, finishToGemini, generatedId, geminiError, geminiUsage, isRecord,
  mergeMessagesUsage, messagesError, messagesUsage, records, reportUnknown, sanitizeId, stripModelPrefix, usageFromGemini,
} from "./shared.ts"

const RESPONSE_KEYS = new Set(["candidates", "promptFeedback", "usageMetadata", "modelVersion", "responseId", "modelStatus", "createTime"])
const CANDIDATE_KEYS = new Set(["content", "finishReason", "finishMessage", "index", "safetyRatings", "citationMetadata", "tokenCount", "avgLogprobs", "logprobsResult", "groundingMetadata", "groundingAttributions", "urlContextMetadata"])
// Metadata Gemini attaches to a candidate that Messages has no field for.
const CANDIDATE_METADATA = ["citationMetadata", "groundingMetadata", "groundingAttributions", "urlContextMetadata", "logprobsResult"]
const MESSAGES_RESPONSE_KEYS = new Set(["id", "type", "role", "model", "content", "stop_reason", "stop_sequence", "usage", "container", "context_management"])

export function callIdFromGemini(call: Payload): string {
  return typeof call.id === "string" && call.id ? sanitizeId(call.id) : generatedId()
}

export function messageId(responseId: unknown): string {
  return typeof responseId === "string" && responseId ? `msg_${sanitizeId(responseId)}` : `msg_${crypto.randomUUID().replace(/-/g, "")}`
}

/** Gemini GenerateContentResponse (or error body) → Messages response. */
export function toMessagesResponse(payload: Payload, options: TranslateOptions = {}): Payload {
  if (isRecord(payload.error)) return messagesError(payload.error)
  reportUnknown(payload, RESPONSE_KEYS, "", options)
  const candidates = payload.candidates === undefined || payload.candidates === null ? [] : records(payload.candidates, "candidates")
  if (candidates.length > 1) options.onDropped?.("candidates.1")
  const candidate = candidates[0]

  let content: Payload[] = []
  let stopReason: string
  if (candidate) {
    reportUnknown(candidate, CANDIDATE_KEYS, "candidates.0", options)
    for (const key of CANDIDATE_METADATA) if (candidate[key] !== undefined && candidate[key] !== null) options.onDropped?.(`candidates.0.${key}`)
    const parts = isRecord(candidate.content) && candidate.content.parts !== undefined ? records(candidate.content.parts, "candidates.0.content.parts") : []
    content = partsToBlocks(parts, "candidates.0.content.parts", "assistant", { options, response: true, callId: callIdFromGemini })
    const end = finishFromGemini(candidate.finishReason, candidate.finishMessage, content.some((block) => block.type === "tool_use"), "candidates.0.finishReason", options)
    if ("error" in end) return end.error
    stopReason = end.stop
  } else if (isRecord(payload.promptFeedback) && payload.promptFeedback.blockReason) {
    // Gemini blocked the prompt before generating anything.
    stopReason = "refusal"
  } else throw new UnsupportedFeatureError("candidates")

  return {
    id: messageId(payload.responseId),
    type: "message",
    role: "assistant",
    model: stripModelPrefix(payload.modelVersion) ?? options.model ?? "",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: messagesUsage(usageFromGemini(payload.usageMetadata) ?? emptyUsage()),
  }
}

/** Messages response (or error) → Gemini GenerateContentResponse (or error body). */
export function fromMessagesResponse(payload: Payload, options: TranslateOptions = {}): Payload {
  if (payload.type === "error") return geminiError(payload.error)
  reportUnknown(payload, MESSAGES_RESPONSE_KEYS, "", options)
  if (payload.stop_sequence !== undefined && payload.stop_sequence !== null) options.onDropped?.("stop_sequence")
  const parts = blocksToModelParts(records(payload.content ?? [], "content"), "content", options, "response", () => true)
  const usage = emptyUsage()
  mergeMessagesUsage(usage, payload.usage)
  const out: Payload = {
    candidates: [{ content: { role: "model", parts }, finishReason: finishToGemini(payload.stop_reason, options), index: 0 }],
    usageMetadata: geminiUsage(usage),
  }
  const model = typeof payload.model === "string" && payload.model ? payload.model : options.model
  if (model) out.modelVersion = model
  if (typeof payload.id === "string") out.responseId = payload.id.replace(/^msg_/, "")
  return out
}
