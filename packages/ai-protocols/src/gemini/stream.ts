import { translateBatches } from "../batches.ts"
import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { partBlocks, readThought, redactedPart } from "./parts.ts"
import { callIdFromGemini, messageId } from "./response.ts"
import {
  emptyUsage, finishFromGemini, finishToGemini, geminiError, geminiUsage, isRecord, mergeMessagesUsage, messagesError,
  messagesUsage, records, stripModelPrefix, usageFromGemini,
} from "./shared.ts"

const EMPTY: readonly Payload[] = []

/**
 * Gemini streamGenerateContent chunks → Messages stream events. Text and
 * thoughts stream as deltas; Gemini sends each function call whole, so it
 * becomes one tool_use block with a single input_json_delta.
 */
export function toMessagesStream(source: AsyncIterable<Payload>, options: TranslateOptions = {}): AsyncIterable<Payload> {
  return translateBatches(source, () => createToMessagesTranslator(options))
}

function createToMessagesTranslator(options: TranslateOptions) {
  let started = false
  let index = -1
  let open: "text" | "thinking" | undefined
  let finishReason: unknown
  let finishMessage: unknown
  let blocked = false
  let hasToolUse = false
  let usage = emptyUsage()
  let droppedCandidates = false

  const close = (): Payload[] => {
    if (!open) return []
    open = undefined
    return [{ type: "content_block_stop", index }]
  }
  const startBlock = (block: Payload): Payload[] => {
    const events = close()
    index++
    events.push({ type: "content_block_start", index, content_block: block })
    return events
  }
  const delta = (value: Payload): Payload => ({ type: "content_block_delta", index, delta: value })

  const blockEvents = (block: Payload): Payload[] => {
    switch (block.type) {
      case "text": {
        const events = open === "text" ? [] : startBlock({ type: "text", text: "" })
        open = "text"
        events.push(delta({ type: "text_delta", text: block.text as string }))
        return events
      }
      case "thinking": {
        // A signature carried over from a part that is not a thought.
        const events = startBlock({ type: "thinking", thinking: "", signature: "" })
        events.push(delta({ type: "signature_delta", signature: block.signature as string }), { type: "content_block_stop", index })
        return events
      }
      case "tool_use": {
        hasToolUse = true
        const events = startBlock({ type: "tool_use", id: block.id, name: block.name, input: {} })
        events.push(delta({ type: "input_json_delta", partial_json: JSON.stringify(block.input) }), { type: "content_block_stop", index })
        return events
      }
      default:
        throw new UnsupportedFeatureError(`content_block.${String(block.type)}`)
    }
  }

  const thoughtEvents = (text: string, signature: string | undefined): Payload[] => {
    const events = open === "thinking" ? [] : startBlock({ type: "thinking", thinking: "", signature: "" })
    open = "thinking"
    if (text) events.push(delta({ type: "thinking_delta", thinking: text }))
    if (signature) events.push(delta({ type: "signature_delta", signature }), ...close())
    return events
  }

  const translator = {
    push,
    finished: false,
    end(): Payload[] {
      if (finishReason === undefined && !blocked) {
        // The Gemini stream ended without a finish reason: the connection dropped.
        return [{ type: "error", error: { type: "api_error", message: "Gemini stream ended before finishReason" } }]
      }
      const out = close()
      const end = finishReason === undefined ? { stop: "refusal" as const } : finishFromGemini(finishReason, finishMessage, hasToolUse, "candidates.0.finishReason", options)
      if ("error" in end) {
        out.push(end.error)
        return out
      }
      out.push(
        { type: "message_delta", delta: { stop_reason: end.stop, stop_sequence: null }, usage: messagesUsage(usage) },
        { type: "message_stop" },
      )
      return out
    },
  }
  return translator

  function push(chunk: Payload): readonly Payload[] {
    if (isRecord(chunk.error)) {
      translator.finished = true
      return [messagesError(chunk.error)]
    }
    const out: Payload[] = []
    usage = usageFromGemini(chunk.usageMetadata) ?? usage
    if (!started) {
      started = true
      const message = {
        id: messageId(chunk.responseId),
        type: "message",
        role: "assistant",
        model: stripModelPrefix(chunk.modelVersion) ?? options.model ?? "",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: messagesUsage({ ...usage, output: 0 }),
      }
      out.push({ type: "message_start", message })
    }
    if (isRecord(chunk.promptFeedback) && chunk.promptFeedback.blockReason) blocked = true
    const candidates = chunk.candidates === undefined || chunk.candidates === null ? [] : records(chunk.candidates, "candidates")
    if (candidates.length > 1 && !droppedCandidates) {
      droppedCandidates = true
      options.onDropped?.("candidates.1")
    }
    const candidate = candidates.find((entry) => entry.index === undefined || entry.index === 0)
    if (!candidate) return out
    const parts = isRecord(candidate.content) && candidate.content.parts !== undefined ? records(candidate.content.parts, "candidates.0.content.parts") : []
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const path = `candidates.0.content.parts.${i}`
      const thought = readThought(part, path, "assistant", options)
      if (thought) {
        out.push(...thoughtEvents(thought.text, thought.signature))
        continue
      }
      for (const block of partBlocks(part, path, "assistant", { options, response: true, callId: callIdFromGemini })) out.push(...blockEvents(block))
    }
    if (candidate.finishReason && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED") {
      finishReason = candidate.finishReason
      finishMessage = candidate.finishMessage
    }
    return out
  }
}

interface Block {
  type: "text" | "thinking" | "redacted_thinking" | "tool_use"
  id: string
  name: string
  json: string
  input: unknown
  signature: string
}

/**
 * Messages stream events → Gemini streamGenerateContent chunks. Text and
 * thinking deltas become chunks as they arrive. Gemini needs a function
 * call's arguments whole, so input_json_delta is buffered until the block stops.
 */
export function fromMessagesStream(events: AsyncIterable<Payload>, options: TranslateOptions = {}): AsyncIterable<Payload> {
  return translateBatches(events, () => createFromMessagesTranslator(options))
}

function createFromMessagesTranslator(options: TranslateOptions) {
  let started = false
  let responseId: string | undefined
  let model: string | undefined = options.model
  let stopReason: unknown
  const usage = emptyUsage()
  const blocks = new Map<number, Block>()

  const chunk = (parts: Payload[], end?: Payload): Payload => {
    const out: Payload = { candidates: [{ content: { role: "model", parts }, index: 0, ...end }] }
    if (end) out.usageMetadata = geminiUsage(usage)
    if (model) out.modelVersion = model
    if (responseId) out.responseId = responseId
    return out
  }

  const stopBlock = (blockIndex: number): Payload[] => {
    const block = blocks.get(blockIndex)
    if (!block) throw new Error(`Messages stream stopped unknown content block ${blockIndex}`)
    blocks.delete(blockIndex)
    switch (block.type) {
      case "thinking":
        return block.signature ? [chunk([{ text: "", thought: true, thoughtSignature: block.signature }])] : []
      case "tool_use": {
        let args = block.input
        if (block.json) {
          try {
            args = JSON.parse(block.json)
          } catch {
            throw new UnsupportedFeatureError("content_block_delta.delta.partial_json")
          }
        }
        if (args !== undefined && !isRecord(args)) throw new UnsupportedFeatureError("content_block_delta.delta.partial_json")
        return [chunk([{ functionCall: { id: block.id, name: block.name, args: args ?? {} } }])]
      }
      default:
        return []
    }
  }

  const translator = {
    push,
    finished: false,
    // The Messages stream ended without message_stop: the connection dropped.
    end: () => [geminiError({ type: "api_error", message: "Messages stream ended before message_stop" })],
  }
  return translator

  function push(event: Payload): readonly Payload[] {
    switch (event.type) {
      case "message_start": {
        if (started) throw new Error("Messages stream sent message_start twice")
        started = true
        const message = isRecord(event.message) ? event.message : {}
        if (typeof message.id === "string") responseId = message.id.replace(/^msg_/, "")
        if (typeof message.model === "string" && message.model) model = message.model
        mergeMessagesUsage(usage, message.usage)
        return EMPTY
      }
      case "content_block_start": {
        requireStart(started, event.type)
        const block = isRecord(event.content_block) ? event.content_block : {}
        const state: Block = { type: "text", id: "", name: "", json: "", input: {}, signature: "" }
        let emitted: readonly Payload[] = EMPTY
        switch (block.type) {
          case "text":
            if (typeof block.text === "string" && block.text) emitted = [chunk([{ text: block.text }])]
            break
          case "thinking":
            state.type = "thinking"
            if (typeof block.thinking === "string" && block.thinking) emitted = [chunk([{ text: block.thinking, thought: true }])]
            if (typeof block.signature === "string") state.signature = block.signature
            break
          case "redacted_thinking":
            if (typeof block.data !== "string") throw new UnsupportedFeatureError("content_block.data")
            state.type = "redacted_thinking"
            emitted = [chunk([redactedPart(block.data)])]
            break
          case "tool_use":
            if (typeof block.id !== "string" || typeof block.name !== "string") throw new UnsupportedFeatureError("content_block")
            Object.assign(state, { type: "tool_use", id: block.id, name: block.name, input: block.input })
            break
          default:
            throw new UnsupportedFeatureError("content_block.type")
        }
        blocks.set(blockIndexOf(event), state)
        return emitted
      }
      case "content_block_delta": {
        requireStart(started, event.type)
        const state = blocks.get(blockIndexOf(event))
        if (!state) throw new Error(`Messages stream delta for unknown content block ${String(event.index)}`)
        const delta = isRecord(event.delta) ? event.delta : {}
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          return delta.text ? [chunk([{ text: delta.text }])] : EMPTY
        }
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          return delta.thinking ? [chunk([{ text: delta.thinking, thought: true }])] : EMPTY
        }
        if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          state.signature += delta.signature
          return EMPTY
        }
        if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          state.json += delta.partial_json
          return EMPTY
        }
        if (delta.type === "citations_delta") {
          options.onDropped?.("content_block_delta.delta.citation")
          return EMPTY
        }
        throw new UnsupportedFeatureError("content_block_delta.delta.type")
      }
      case "content_block_stop":
        requireStart(started, event.type)
        return stopBlock(blockIndexOf(event))
      case "message_delta": {
        requireStart(started, event.type)
        const delta = isRecord(event.delta) ? event.delta : {}
        if (delta.stop_reason !== undefined) stopReason = delta.stop_reason
        if (delta.stop_sequence !== undefined && delta.stop_sequence !== null) options.onDropped?.("message_delta.delta.stop_sequence")
        mergeMessagesUsage(usage, event.usage)
        return EMPTY
      }
      case "message_stop": {
        requireStart(started, event.type)
        const out: Payload[] = []
        // A block cut off without content_block_stop still ends its part.
        for (const open of blocks.keys()) out.push(...stopBlock(open))
        translator.finished = true
        out.push(chunk([{ text: "" }], { finishReason: finishToGemini(stopReason, options) }))
        return out
      }
      case "error":
        translator.finished = true
        return [geminiError(event.error)]
      case "ping":
        return EMPTY
      default:
        options.onDropped?.(String(event.type))
        return EMPTY
    }
  }
}

function requireStart(started: boolean, type: unknown): void {
  if (!started) throw new Error(`Messages stream sent ${String(type)} before message_start`)
}

function blockIndexOf(event: Payload): number {
  if (typeof event.index !== "number") throw new Error(`Messages stream ${String(event.type)} has no index`)
  return event.index
}
