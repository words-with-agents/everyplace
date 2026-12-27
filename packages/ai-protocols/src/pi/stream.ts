import { translateBatches } from "../batches.ts"
import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord } from "../fields.ts"
import { blockIndexOf, updateStopReason } from "../messages-stream.ts"
import { isFailure } from "./response.ts"
import {
  assistantMeta, errorPayload, finalArguments, mergeUsage, messagesId, messagesStopReason, messagesUsage,
  PartialArguments, piStop, piUsage, text, toolUse,
} from "./shared.ts"
import type { PiUsage } from "./types.ts"

const EMPTY: readonly Payload[] = []

type Op = { op: "start", block: Payload } | { op: "delta", delta: Payload } | { op: "stop" }

/**
 * One Pi content block. Messages blocks stream strictly one after another, so
 * only the oldest unfinished lane streams live and later lanes buffer their ops.
 */
interface Lane {
  kind: "text" | "thinking" | "redacted" | "tool"
  ops: Op[]
  index: number
  streamed: string
  ended: boolean
  // A tool call whose id and name arrive only with toolcall_end cannot start yet.
  ready: boolean
}

/** Pi stream events to Messages stream events. Pi's `*_end` and `done` events are authoritative: content they add is sent as a final delta. */
export function toMessagesStream(events: AsyncIterable<Payload>, options: TranslateOptions = {}): AsyncIterable<Payload> {
  return translateBatches(events, () => createToMessagesTranslator(options))
}

function createToMessagesTranslator(options: TranslateOptions) {
  let started = false
  let nextIndex = 0
  const lanes = new Map<number, Lane>()
  let queue: Lane[] = []
  let queueHead = 0

  const event = (lane: Lane, op: Op): Payload => {
    switch (op.op) {
      case "start":
        lane.index = nextIndex++
        return { type: "content_block_start", index: lane.index, content_block: op.block }
      case "delta":
        return { type: "content_block_delta", index: lane.index, delta: op.delta }
      case "stop":
        return { type: "content_block_stop", index: lane.index }
    }
  }

  const drain = (): readonly Payload[] => {
    if (queueHead >= queue.length || !queue[queueHead]!.ready) return EMPTY
    const out: Payload[] = []
    while (queueHead < queue.length && queue[queueHead]!.ready) {
      const lane = queue[queueHead]!
      for (const op of lane.ops) out.push(event(lane, op))
      lane.ops = []
      if (!lane.ended) break
      queueHead++
    }
    if (queueHead === queue.length) {
      queue.length = 0
      queueHead = 0
    } else if (queueHead >= 64 && queueHead * 2 >= queue.length) {
      queue = queue.slice(queueHead)
      queueHead = 0
    }
    return out.length === 0 ? EMPTY : out
  }

  const open = (contentIndex: number, kind: "text" | "thinking" | "tool", block: Payload): void => {
    if (lanes.has(contentIndex)) throw new Error(`Pi stream started content ${contentIndex} twice`)
    const lane: Lane = { kind, ops: [], index: -1, streamed: "", ended: false, ready: true }
    if (kind === "text") lane.ops.push({ op: "start", block: { type: "text", text: "" } })
    else if (kind === "thinking" && block.redacted === true) {
      lane.kind = "redacted"
      lane.ops.push({ op: "start", block: { type: "redacted_thinking", data: text(block.thinkingSignature) } })
    } else if (kind === "thinking") lane.ops.push({ op: "start", block: { type: "thinking", thinking: "", signature: "" } })
    else if (typeof block.id === "string" && block.id && typeof block.name === "string" && block.name) {
      lane.ops.push({ op: "start", block: { type: "tool_use", id: block.id, name: block.name, input: {} } })
    } else lane.ready = false
    lanes.set(contentIndex, lane)
    queue.push(lane)
  }

  const getLane = (contentIndex: unknown): Lane => {
    const found = typeof contentIndex === "number" ? lanes.get(contentIndex) : undefined
    if (!found) throw new Error(`Pi stream sent an event for unknown content ${String(contentIndex)}`)
    return found
  }

  const append = (lane: Lane, delta: string): void => {
    if (!delta || lane.kind === "redacted") return
    lane.streamed += delta
    if (lane.kind === "text") lane.ops.push({ op: "delta", delta: { type: "text_delta", text: delta } })
    else if (lane.kind === "thinking") lane.ops.push({ op: "delta", delta: { type: "thinking_delta", thinking: delta } })
    else lane.ops.push({ op: "delta", delta: { type: "input_json_delta", partial_json: delta } })
  }

  // Sends what the authoritative final text adds to the streamed text. Messages cannot take back what it already sent.
  const settle = (lane: Lane, final: string, path: string): void => {
    if (final === lane.streamed) return
    if (final.startsWith(lane.streamed)) append(lane, final.slice(lane.streamed.length))
    else options.onDropped?.(path)
  }

  const end = (lane: Lane, block: Payload, path: string): void => {
    if (lane.ended) return
    switch (lane.kind) {
      case "text":
        if (block.textSignature !== undefined) options.onDropped?.(`${path}.textSignature`)
        settle(lane, text(block.text), `${path}.text`)
        break
      case "thinking":
        settle(lane, text(block.thinking), `${path}.thinking`)
        if (text(block.thinkingSignature)) lane.ops.push({ op: "delta", delta: { type: "signature_delta", signature: text(block.thinkingSignature) } })
        if (block.redacted === true) options.onDropped?.(`${path}.redacted`)
        break
      case "tool": {
        const call = toolUse(block, path, options)
        if (!lane.ready) {
          lane.ops.unshift({ op: "start", block: { ...call, input: {} } })
          lane.ready = true
        }
        const input = call.input as Payload
        if (!lane.streamed) append(lane, Object.keys(input).length ? JSON.stringify(input) : "")
        else if (options.onDropped && !sameJson(lane.streamed, input)) options.onDropped(`${path}.arguments`)
        break
      }
      case "redacted":
        break
    }
    lane.ops.push({ op: "stop" })
    lane.ended = true
  }

  // Closes every lane from the final message and streams any block Pi never announced.
  const finish = (message: Payload): readonly Payload[] => {
    const content = Array.isArray(message.content) ? message.content : []
    content.forEach((block: unknown, contentIndex) => {
      if (!isRecord(block)) return
      const kind = block.type === "toolCall" ? "tool" : block.type === "thinking" ? "thinking" : block.type === "text" ? "text" : undefined
      if (!kind) throw new UnsupportedFeatureError(`message.content.${contentIndex}.type`)
      if (!lanes.has(contentIndex)) open(contentIndex, kind, block)
      end(lanes.get(contentIndex)!, block, `message.content.${contentIndex}`)
    })
    for (const unfinished of lanes.values()) if (!unfinished.ended) end(unfinished, {}, "message.content")
    return drain()
  }

  const stop = (message: Payload, reason: unknown): Payload[] => [
    ...finish(message),
    { type: "message_delta", delta: { stop_reason: messagesStopReason(reason, message.rawStopReason), stop_sequence: null }, usage: messagesUsage(message.usage) },
    { type: "message_stop" },
  ]

  const translator = {
    push,
    finished: false,
    end: () => [errorPayload(undefined, "Pi stream ended before done")],
  }
  return translator

  function push(piEvent: Payload): readonly Payload[] {
    const partial = isRecord(piEvent.partial) ? piEvent.partial : {}
    const block = (): Payload => {
      const content = Array.isArray(partial.content) ? partial.content : []
      const found: unknown = typeof piEvent.contentIndex === "number" ? content[piEvent.contentIndex] : undefined
      return isRecord(found) ? found : {}
    }
    if (!started && piEvent.type !== "start" && piEvent.type !== "error") throw new Error(`Pi stream sent ${String(piEvent.type)} before start`)
    switch (piEvent.type) {
      case "start":
        if (started) throw new Error("Pi stream sent start twice")
        started = true
        return [{
          type: "message_start",
          message: {
            id: messagesId(partial.responseId),
            type: "message",
            role: "assistant",
            model: text(partial.responseModel) || text(partial.model) || (options.model ?? ""),
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: messagesUsage(partial.usage),
          },
        }]
      case "text_start":
      case "thinking_start":
      case "toolcall_start": {
        const kind = piEvent.type === "text_start" ? "text" : piEvent.type === "thinking_start" ? "thinking" : "tool"
        if (typeof piEvent.contentIndex !== "number") throw new Error(`Pi stream ${piEvent.type} has no contentIndex`)
        open(piEvent.contentIndex, kind, block())
        return drain()
      }
      case "text_delta":
      case "thinking_delta":
      case "toolcall_delta":
        append(getLane(piEvent.contentIndex), text(piEvent.delta))
        return drain()
      case "text_end":
        end(getLane(piEvent.contentIndex), { ...block(), text: text(piEvent.content) }, `content.${String(piEvent.contentIndex)}`)
        return drain()
      case "thinking_end":
        end(getLane(piEvent.contentIndex), { ...block(), thinking: text(piEvent.content) }, `content.${String(piEvent.contentIndex)}`)
        return drain()
      case "toolcall_end":
        end(getLane(piEvent.contentIndex), isRecord(piEvent.toolCall) ? piEvent.toolCall : block(), `content.${String(piEvent.contentIndex)}`)
        return drain()
      case "done":
        if (piEvent.reason === "deferred") throw new UnsupportedFeatureError("done.reason")
        translator.finished = true
        return stop(isRecord(piEvent.message) ? piEvent.message : {}, piEvent.reason)
      case "error": {
        const message = isRecord(piEvent.error) ? piEvent.error : {}
        translator.finished = true
        if (started && !isFailure(message)) return stop(message, message.stopReason)
        return [errorPayload(message.errorMessage, piEvent.reason === "aborted" ? "Request aborted" : "Request failed")]
      }
      default:
        options.onDropped?.(String(piEvent.type))
        return EMPTY
    }
  }
}

function sameJson(streamed: string, input: Payload): boolean {
  try {
    return JSON.stringify(JSON.parse(streamed)) === JSON.stringify(input)
  } catch {
    return false
  }
}

const DELTA_KINDS: Record<string, Block["kind"]> = { text_delta: "text", thinking_delta: "thinking", signature_delta: "thinking", input_json_delta: "tool" }

interface Block {
  kind: "text" | "thinking" | "redacted" | "tool"
  content: Payload
  contentIndex: number
  partialArgs?: PartialArguments
}

/**
 * Messages stream events to Pi stream events. Like Pi's own streams, every
 * event's `partial` is the one live message, so it shows the reply so far
 * when read, not when the event was made.
 */
export function fromMessagesStream(events: AsyncIterable<Payload>, options: TranslateOptions = {}): AsyncIterable<Payload> {
  return translateBatches(events, () => createFromMessagesTranslator(options))
}

function createFromMessagesTranslator(options: TranslateOptions) {
  let partial: Payload | undefined
  let usage: PiUsage = piUsage(undefined)
  let stopReason: unknown
  const blocks = new Map<number, Block>()

  const fail = (message: string): Payload => {
    const error = partial ?? { role: "assistant", content: [], ...assistantMeta(undefined, options), usage, timestamp: Date.now() }
    error.stopReason = "error"
    error.errorMessage = message
    return { type: "error", reason: "error", error }
  }

  const start = (index: number, source: Payload, message: Payload): Payload[] => {
    if (blocks.has(index)) throw new Error(`Messages stream started content block ${index} twice`)
    const content = message.content as Payload[]
    const contentIndex = content.length
    const at = { contentIndex, partial: message }
    switch (source.type) {
      case "text": {
        const block: Block = { kind: "text", content: { type: "text", text: "" }, contentIndex }
        content.push(block.content)
        blocks.set(index, block)
        return [{ type: "text_start", ...at }, ...delta(block, { type: "text_delta", text: source.text }, `content_block.${index}`)]
      }
      case "thinking": {
        const block: Block = { kind: "thinking", content: { type: "thinking", thinking: "", thinkingSignature: text(source.signature) }, contentIndex }
        content.push(block.content)
        blocks.set(index, block)
        return [{ type: "thinking_start", ...at }, ...delta(block, { type: "thinking_delta", thinking: source.thinking }, `content_block.${index}`)]
      }
      case "redacted_thinking": {
        const block: Block = { kind: "redacted", content: { type: "thinking", thinking: "", thinkingSignature: text(source.data), redacted: true }, contentIndex }
        content.push(block.content)
        blocks.set(index, block)
        return [{ type: "thinking_start", ...at }]
      }
      case "tool_use": {
        if (typeof source.id !== "string" || typeof source.name !== "string") throw new UnsupportedFeatureError("content_block")
        const partialArgs = new PartialArguments()
        const blockContent: Payload = { type: "toolCall", id: source.id, name: source.name }
        Object.defineProperty(blockContent, "arguments", {
          enumerable: true,
          configurable: true,
          get: () => partialArgs.parse(),
          set(value: unknown) {
            Object.defineProperty(blockContent, "arguments", { value, writable: true, enumerable: true, configurable: true })
          },
        })
        const block: Block = { kind: "tool", content: blockContent, contentIndex, partialArgs }
        content.push(block.content)
        blocks.set(index, block)
        const input = isRecord(source.input) && Object.keys(source.input).length ? JSON.stringify(source.input) : ""
        return [{ type: "toolcall_start", ...at }, ...delta(block, { type: "input_json_delta", partial_json: input }, `content_block.${index}`)]
      }
      default:
        throw new UnsupportedFeatureError("content_block.type")
    }
  }

  const delta = (block: Block, source: Payload, path: string): Payload[] => {
    const at = { contentIndex: block.contentIndex, partial: partial! }
    if (source.type === "citations_delta") {
      options.onDropped?.(`${path}.citation`)
      return []
    }
    const deltaType = text(source.type)
    const kind = Object.hasOwn(DELTA_KINDS, deltaType) ? DELTA_KINDS[deltaType] : undefined
    if (!kind) throw new UnsupportedFeatureError(`${path}.type`)
    if (kind !== block.kind) throw new Error(`Messages stream sent ${String(source.type)} to a ${block.kind} block`)
    switch (source.type) {
      case "text_delta": {
        const chunk = text(source.text)
        if (!chunk) return []
        block.content.text = text(block.content.text) + chunk
        return [{ type: "text_delta", ...at, delta: chunk }]
      }
      case "thinking_delta": {
        const chunk = text(source.thinking)
        if (!chunk) return []
        block.content.thinking = text(block.content.thinking) + chunk
        return [{ type: "thinking_delta", ...at, delta: chunk }]
      }
      case "signature_delta":
        block.content.thinkingSignature = text(block.content.thinkingSignature) + text(source.signature)
        return []
      default: {
        const chunk = text(source.partial_json)
        if (!chunk) return []
        block.partialArgs!.push(chunk)
        return [{ type: "toolcall_delta", ...at, delta: chunk }]
      }
    }
  }

  const stop = (index: number): Payload[] => {
    const block = blocks.get(index)
    if (!block) throw new Error(`Messages stream stopped unknown content block ${index}`)
    blocks.delete(index)
    const at = { contentIndex: block.contentIndex, partial: partial! }
    switch (block.kind) {
      case "text":
        return [{ type: "text_end", ...at, content: text(block.content.text) }]
      case "thinking":
      case "redacted":
        return [{ type: "thinking_end", ...at, content: text(block.content.thinking) }]
      case "tool": {
        const parsed = finalArguments(block.partialArgs!.source)
        block.content.arguments = parsed.arguments
        if (parsed.argumentsError) block.content.argumentsError = parsed.argumentsError
        return [{ type: "toolcall_end", ...at, toolCall: block.content }]
      }
    }
  }

  const translator = {
    push,
    finished: false,
    end: () => [fail("Messages stream ended before message_stop")],
  }
  return translator

  function push(event: Payload): readonly Payload[] {
    if (!partial && event.type !== "message_start" && event.type !== "error" && event.type !== "ping") {
      throw new Error(`Messages stream sent ${String(event.type)} before message_start`)
    }
    switch (event.type) {
      case "message_start": {
        if (partial) throw new Error("Messages stream sent message_start twice")
        const message = isRecord(event.message) ? event.message : {}
        usage = piUsage(message.usage)
        partial = { role: "assistant", content: [], ...assistantMeta(message.model, options), usage, stopReason: "stop", timestamp: Date.now() }
        if (typeof message.model === "string") partial.responseModel = message.model
        if (typeof message.id === "string") partial.responseId = message.id
        return [{ type: "start", partial }]
      }
      case "content_block_start":
        return start(blockIndexOf(event), isRecord(event.content_block) ? event.content_block : {}, partial!)
      case "content_block_delta": {
        const block = blocks.get(blockIndexOf(event))
        if (!block) throw new Error(`Messages stream delta for unknown content block ${blockIndexOf(event)}`)
        return delta(block, isRecord(event.delta) ? event.delta : {}, "content_block_delta.delta")
      }
      case "content_block_stop":
        return stop(blockIndexOf(event))
      case "message_delta":
        stopReason = updateStopReason(event, stopReason, options)
        mergeUsage(usage, event.usage)
        return EMPTY
      case "message_stop": {
        const out: Payload[] = []
        // A block cut off without content_block_stop still ends.
        for (const blockIndex of blocks.keys()) out.push(...stop(blockIndex))
        const message = partial!
        const end = piStop(stopReason)
        message.stopReason = end.reason
        if (typeof stopReason === "string") {
          message.rawStopReason = stopReason
          message.endTurn = stopReason === "end_turn"
        }
        translator.finished = true
        if (end.error) {
          message.errorMessage = end.error
          out.push({ type: "error", reason: "error", error: message })
        } else out.push({ type: "done", reason: end.reason, message })
        return out
      }
      case "error": {
        const error = isRecord(event.error) ? event.error : {}
        translator.finished = true
        return [fail(text(error.message) || text(error.type) || "Messages request failed")]
      }
      case "ping":
        return EMPTY
      default:
        options.onDropped?.(String(event.type))
        return EMPTY
    }
  }
}
