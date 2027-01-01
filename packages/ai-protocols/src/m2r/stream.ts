import { translateBatches } from "../batches.ts"
import { UnsupportedFeatureError } from "../contract.ts"
import type { Payload, TranslateOptions } from "../contract.ts"
import { isRecord, records } from "../fields.ts"
import { errorPayload, messagesUsage, reasoningText, stopReason, text } from "./shared.ts"

/** Translates parsed Responses stream events into parsed Messages stream events. */
export function stream(events: AsyncIterable<Payload>, options?: TranslateOptions): AsyncIterable<Payload> {
  return translateBatches(events, () => new StreamTranslator(options))
}

type Op = { kind: "start"; block: Payload } | { kind: "delta"; delta: Payload } | { kind: "stop" }

/**
 * One Responses output item. Responses may interleave items, but Messages blocks are strictly
 * sequential, so only the oldest unfinished item streams live and later items buffer their ops.
 */
interface Lane {
  index: number
  type: string
  ops: Op[]
  done: boolean
  open: boolean
  block: number
  partIndex: number
  text: string
  signature: string
  callId: string
  name: string
  args: string
  started: boolean
}

const EMPTY_RECORD: Payload = Object.freeze({})
const EMPTY_OUT: readonly Payload[] = []

const quiet = new Set([
  "response.in_progress",
  "response.queued",
  "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.done",
  "response.reasoning_text.done",
])

class StreamTranslator {
  finished = false
  #options: TranslateOptions | undefined
  #lanes = new Map<number, Lane>()
  #lanesByCallId = new Map<string, Lane>()
  #queue: Lane[] = []
  #queueHead = 0
  #out: Payload[] = []
  #nextBlock = 0
  #started = false
  #toolUse = false
  #refusal = false

  constructor(options: TranslateOptions | undefined) {
    this.#options = options
  }

  push(event: Payload): readonly Payload[] {
    const type = text(event.type)
    const index = typeof event.output_index === "number" ? event.output_index : this.#lanes.size - 1
    if (type !== "error" && type !== "response.failed") this.#start(event.response)
    switch (type) {
      case "response.created":
        break
      case "response.output_item.added":
        this.#add(index, isRecord(event.item) ? event.item : EMPTY_RECORD)
        break
      case "response.content_part.added": {
        if (this.#lanes.get(index)?.done) break
        const part = isRecord(event.part) ? event.part : EMPTY_RECORD
        if (part.type !== "output_text" && part.type !== "refusal") {
          throw new UnsupportedFeatureError(`output[${index}].content[${String(event.content_index)}].type`)
        }
        this.#openText(this.#lane(index, "message"), event.content_index)
        break
      }
      case "response.output_text.delta":
      case "response.refusal.delta": {
        const lane = this.#lane(index, "message")
        if (lane.done) break
        if (type === "response.refusal.delta") this.#refusal = true
        if (!lane.open || (typeof event.content_index === "number" && event.content_index > lane.partIndex)) {
          this.#openText(lane, event.content_index)
        }
        this.#appendText(lane, text(event.delta))
        break
      }
      case "response.output_text.done":
      case "response.refusal.done":
      case "response.content_part.done": {
        const lane = this.#lane(index, "message")
        if (lane.done) break
        const part = isRecord(event.part) ? event.part : event
        this.#syncText(lane, event.content_index, part)
        if (type === "response.content_part.done") this.#close(lane)
        break
      }
      case "response.output_text.annotation.added":
        this.#options?.onDropped?.(`output[${index}].content[${String(event.content_index)}].annotations`)
        break
      case "response.reasoning_summary_part.added": {
        const lane = this.#lane(index, "reasoning")
        if (lane.text) this.#thinking(lane, "\n\n")
        break
      }
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        this.#thinking(this.#lane(index, "reasoning"), text(event.delta))
        break
      case "response.function_call_arguments.delta":
        this.#appendArgs(this.#lane(index, "function_call"), text(event.delta))
        break
      case "response.function_call_arguments.done":
        this.#syncArgs(this.#lane(index, "function_call"), text(event.arguments))
        break
      case "response.output_item.done": {
        const item = isRecord(event.item) ? event.item : EMPTY_RECORD
        this.#finish(this.#lanes.get(index) ?? this.#add(index, item), item)
        break
      }
      case "response.completed":
      case "response.incomplete":
        this.#complete(isRecord(event.response) ? event.response : EMPTY_RECORD)
        break
      case "response.failed":
        this.#fail(isRecord(event.response) ? event.response.error : undefined, "Responses reply failed")
        break
      case "error":
        this.#fail(isRecord(event.error) ? event.error : event, "Responses stream error")
        break
      default:
        if (!quiet.has(type)) this.#options?.onDropped?.(type)
    }
    this.#pump()
    if (this.#out.length === 0) return EMPTY_OUT
    const out = this.#out
    this.#out = []
    return out
  }

  /** A stream that stops before a terminal event was cut off, so the client must not treat it as complete. */
  end(): Payload[] {
    if (!this.finished) this.#fail(undefined, "Responses stream ended before the reply completed")
    if (this.#out.length === 0) return []
    const out = this.#out
    this.#out = []
    return out
  }

  #start(reply: unknown): void {
    if (this.#started) return
    this.#started = true
    const source = isRecord(reply) ? reply : EMPTY_RECORD
    this.#out.push({
      type: "message_start",
      message: {
        id: text(source.id),
        type: "message",
        role: "assistant",
        model: text(source.model),
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })
  }

  #setCallId(lane: Lane, value: unknown): void {
    if (lane.callId) return
    const cid = text(value)
    if (!cid) return
    lane.callId = cid
    if (!this.#lanesByCallId.has(cid)) this.#lanesByCallId.set(cid, lane)
  }

  #add(index: number, item: Payload): Lane {
    const type = text(item.type)
    if (type !== "message" && type !== "reasoning" && type !== "function_call") throw new UnsupportedFeatureError(`output[${index}].type`)
    const lane = this.#lane(index, type)
    if (lane.done) return lane
    lane.signature ||= text(item.encrypted_content)
    this.#setCallId(lane, item.call_id)
    lane.name ||= text(item.name)
    if (type === "function_call" && lane.name) this.#startTool(lane)
    return lane
  }

  #lane(index: number, type: string): Lane {
    let lane = this.#lanes.get(index)
    if (!lane) {
      lane = { index, type, ops: [], done: false, open: false, block: -1, partIndex: -1, text: "", signature: "", callId: "", name: "", args: "", started: false }
      this.#lanes.set(index, lane)
      this.#queue.push(lane)
    }
    return lane
  }

  #openText(lane: Lane, index: unknown): void {
    this.#close(lane)
    lane.partIndex = typeof index === "number" ? index : lane.partIndex + 1
    lane.text = ""
    lane.open = true
    lane.ops.push({ kind: "start", block: { type: "text", text: "" } })
  }

  #appendText(lane: Lane, delta: string): void {
    if (!delta) return
    lane.text += delta
    lane.ops.push({ kind: "delta", delta: { type: "text_delta", text: delta } })
  }

  #syncText(lane: Lane, index: unknown, part: Payload): void {
    const refusal = part.type === "refusal" || part.type === "response.refusal.done"
    const full = refusal ? text(part.refusal) : text(part.text)
    if (!full) return
    if (refusal) this.#refusal = true
    // Item snapshots also contain earlier parts whose Messages blocks have already closed.
    const firstUnfinished = lane.open ? lane.partIndex : lane.partIndex + 1
    const position = typeof index === "number" ? index : firstUnfinished
    if (position < firstUnfinished) return
    if (position > lane.partIndex) this.#openText(lane, position)
    if (full.startsWith(lane.text)) this.#appendText(lane, full.slice(lane.text.length))
  }

  #close(lane: Lane): void {
    if (!lane.open) return
    lane.open = false
    lane.ops.push({ kind: "stop" })
  }

  #thinking(lane: Lane, delta: string): void {
    if (lane.done) return
    if (!lane.open) {
      lane.open = true
      lane.ops.push({ kind: "start", block: { type: "thinking", thinking: "", signature: "" } })
    }
    lane.text += delta
    lane.ops.push({ kind: "delta", delta: { type: "thinking_delta", thinking: delta } })
  }

  #startTool(lane: Lane): void {
    if (lane.started) return
    lane.started = true
    lane.open = true
    this.#toolUse = true
    lane.ops.push({ kind: "start", block: { type: "tool_use", id: lane.callId, name: lane.name, input: {} } })
    if (lane.args) lane.ops.push({ kind: "delta", delta: { type: "input_json_delta", partial_json: lane.args } })
  }

  #appendArgs(lane: Lane, delta: string): void {
    if (lane.done || !delta) return
    lane.args += delta
    if (lane.started) lane.ops.push({ kind: "delta", delta: { type: "input_json_delta", partial_json: delta } })
  }

  /** Full arguments from a `.done` event only add what the deltas have not sent yet. */
  #syncArgs(lane: Lane, full: string): void {
    if (full.startsWith(lane.args)) this.#appendArgs(lane, full.slice(lane.args.length))
  }

  #finish(lane: Lane, item: Payload): void {
    if (lane.done) return
    if (lane.type === "message") {
      records(item.content ?? [], "content").forEach((part, index) => {
        if (part.type === "output_text" || part.type === "refusal") this.#syncText(lane, index, part)
      })
      this.#close(lane)
    } else if (lane.type === "reasoning") {
      const signature = text(item.encrypted_content) || lane.signature
      if (!lane.text) {
        const done = reasoningText(item)
        if (done) this.#thinking(lane, done)
      }
      if (lane.open) {
        if (signature) lane.ops.push({ kind: "delta", delta: { type: "signature_delta", signature } })
        this.#close(lane)
      } else if (signature) {
        lane.ops.push({ kind: "start", block: { type: "redacted_thinking", data: signature } }, { kind: "stop" })
      }
    } else {
      this.#setCallId(lane, item.call_id)
      lane.name ||= text(item.name)
      this.#syncArgs(lane, text(item.arguments))
      if (lane.name) this.#startTool(lane)
      else this.#options?.onDropped?.(`output[${lane.index}]`)
      this.#close(lane)
    }
    lane.done = true
    // The queued ops hold what is left to send, and lanes live until the stream ends.
    lane.text = ""
    lane.args = ""
    lane.signature = ""
  }

  #complete(reply: Payload): void {
    records(reply.output ?? [], "output").forEach((item, index) => {
      const known = this.#lanes.get(index)
        ?? (typeof item.call_id === "string" && item.call_id ? this.#lanesByCallId.get(item.call_id) : undefined)
      this.#finish(known ?? this.#add(index, item), item)
    })
    for (let i = this.#queueHead; i < this.#queue.length; i++) this.#finish(this.#queue[i]!, EMPTY_RECORD)
    this.#pump()
    this.#out.push(
      {
        type: "message_delta",
        delta: { stop_reason: stopReason(reply, this.#toolUse, this.#refusal), stop_sequence: null },
        usage: messagesUsage(reply.usage),
      },
      { type: "message_stop" },
    )
    this.finished = true
  }

  #fail(error: unknown, fallback: string): void {
    this.#out.push(errorPayload(error, fallback))
    this.finished = true
  }

  #pump(): void {
    while (this.#queueHead < this.#queue.length) {
      const lane = this.#queue[this.#queueHead]!
      for (const op of lane.ops) {
        if (op.kind === "start") {
          lane.block = this.#nextBlock++
          this.#out.push({ type: "content_block_start", index: lane.block, content_block: op.block })
        } else if (op.kind === "delta") {
          this.#out.push({ type: "content_block_delta", index: lane.block, delta: op.delta })
        } else {
          this.#out.push({ type: "content_block_stop", index: lane.block })
        }
      }
      lane.ops = []
      if (!lane.done) {
        if (this.#queueHead >= 64 && this.#queueHead * 2 >= this.#queue.length) {
          this.#queue = this.#queue.slice(this.#queueHead)
          this.#queueHead = 0
        }
        return
      }
      this.#queueHead++
    }
    if (this.#queueHead > 0) {
      this.#queue.length = 0
      this.#queueHead = 0
    }
  }
}
