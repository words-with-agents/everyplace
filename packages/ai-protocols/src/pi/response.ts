import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord, records, reportUnknown } from "../fields.ts"
import { assistantMeta, errorPayload, messagesBlock, messagesId, messagesStopReason, messagesUsage, piBlock, piStop, piUsage, text } from "./shared.ts"

const PI_KEYS = new Set([
  "role", "content", "api", "provider", "model", "responseModel", "responseId", "providerThinkingLevel", "thinkingLevel",
  "diagnostics", "usage", "stopReason", "errorMessage", "rawStopReason", "endTurn", "timestamp", "durationMs",
])
const MESSAGES_KEYS = new Set(["id", "type", "role", "model", "content", "stop_reason", "stop_sequence", "usage", "container"])

/** Pi assistant message to a Messages response, or a Messages error body when Pi reports a failure. */
export function toMessagesResponse(payload: Payload, options: TranslateOptions = {}): Payload {
  if (payload.deferred !== undefined || payload.stopReason === "deferred") throw new UnsupportedFeatureError("deferred")
  if (isFailure(payload)) return errorPayload(payload.errorMessage, payload.stopReason === "aborted" ? "Request aborted" : "Request failed")
  reportUnknown(payload, PI_KEYS, "", options)
  return {
    id: messagesId(payload.responseId),
    type: "message",
    role: "assistant",
    model: text(payload.responseModel) || text(payload.model) || (options.model ?? ""),
    content: records(payload.content ?? [], "content").map((block, index) => messagesBlock(block, `content.${index}`, options)),
    stop_reason: messagesStopReason(payload.stopReason, payload.rawStopReason),
    stop_sequence: null,
    usage: messagesUsage(payload.usage),
  }
}

// Pi reports a refusal as an error but keeps the Messages reason, which goes back as a normal reply.
export function isFailure(message: Payload): boolean {
  return message.stopReason === "aborted" || (message.stopReason === "error" && message.rawStopReason !== "refusal")
}

/** Messages response, or Messages error body, to a Pi assistant message. */
export function fromMessagesResponse(payload: Payload, options: TranslateOptions = {}): Payload {
  const timestamp = Date.now()
  if (payload.type === "error") {
    const error = isRecord(payload.error) ? payload.error : {}
    return {
      role: "assistant",
      content: [],
      ...assistantMeta(undefined, options),
      usage: piUsage(undefined),
      stopReason: "error",
      errorMessage: text(error.message) || text(error.type) || "Messages request failed",
      timestamp,
    }
  }
  reportUnknown(payload, MESSAGES_KEYS, "", options)
  if (payload.stop_sequence !== undefined && payload.stop_sequence !== null) options.onDropped?.("stop_sequence")
  const stop = piStop(payload.stop_reason)
  const message: Payload = {
    role: "assistant",
    content: records(payload.content ?? [], "content").map((block, index) => piBlock(block, `content.${index}`, options)),
    ...assistantMeta(payload.model, options),
    usage: piUsage(payload.usage),
    stopReason: stop.reason,
    timestamp,
  }
  if (typeof payload.model === "string") message.responseModel = payload.model
  if (typeof payload.id === "string") message.responseId = payload.id
  if (stop.error) message.errorMessage = stop.error
  if (typeof payload.stop_reason === "string") {
    message.rawStopReason = payload.stop_reason
    message.endTurn = payload.stop_reason === "end_turn"
  }
  return message
}
