import { translateBatches } from "../batches.ts"
import { UnsupportedFeatureError, type Payload, type TranslateOptions } from "../contract.ts"
import { isRecord } from "../fields.ts"
import { emptyUsage, errorObject, finish, idCore, mergeUsage, now, REDACTED_PREFIX, responseObject, responsesUsage } from "./shared.ts"
import { functionCallItem, messageItem, outputText, reasoningItem } from "./response.ts"

interface Block {
  kind: "text" | "thinking" | "redacted" | "tool"
  item: Payload
  outputIndex: number
  contentIndex: number
  text: string
  signature: string
}

interface Open {
  item: Payload
  outputIndex: number
}

const EMPTY: readonly Payload[] = []

const DELTA_KINDS: Record<string, Block["kind"]> = {
  text_delta: "text",
  thinking_delta: "thinking",
  signature_delta: "thinking",
  input_json_delta: "tool",
}

function cloneItem(item: Payload): Payload {
  if (item.type === "message") {
    return { ...item, content: (item.content as Payload[]).map((part) => outputText(part.text as string)) }
  }
  if (item.type === "reasoning") {
    return { ...item, summary: (item.summary as Payload[]).map((part) => ({ type: part.type, text: part.text })) }
  }
  return { ...item }
}

// Translates parsed Messages stream events into parsed Responses stream
// events. A message item stays open across consecutive text blocks, and each
// item's output_item.done waits until the next item starts or the stream ends,
// so the item cut off by max_tokens can still be marked incomplete.
export function stream(source: AsyncIterable<Payload>, options: TranslateOptions = {}): AsyncIterable<Payload> {
  return translateBatches(source, () => createTranslator(options))
}

function createTranslator(options: TranslateOptions) {
  let sequence = 0
  let started = false
  let id = `resp_${crypto.randomUUID()}`
  let core = ""
  let model: unknown
  let stopReason: unknown
  const createdAt = now()
  const usage = emptyUsage()
  const output: Payload[] = []
  const blocks = new Map<number, Block>()
  let open: Open | undefined

  const emit = (type: string, fields: Payload): Payload => ({ type, sequence_number: sequence++, ...fields })
  const snapshot = (status: string, items: Payload[], extra: { incompleteDetails?: Payload | null; error?: Payload } = {}) =>
    responseObject({ id, model, createdAt, status, output: items, usage: started && status !== "in_progress" ? responsesUsage(usage) : null, ...extra })

  const closeOpen = (status: string): Payload[] => {
    if (!open) return []
    open.item.status = status
    const event = emit("response.output_item.done", { output_index: open.outputIndex, item: cloneItem(open.item) })
    open = undefined
    return [event]
  }

  const addItem = (item: Payload): Payload[] => {
    const events = closeOpen("completed")
    item.status = "in_progress"
    open = { item, outputIndex: output.length }
    output.push(item)
    events.push(emit("response.output_item.added", { output_index: open.outputIndex, item: cloneItem(item) }))
    return events
  }

  const startBlock = (index: number, block: Payload): Payload[] => {
    switch (block.type) {
      case "text": {
        const events = open?.item.type === "message" ? [] : addItem(messageItem(core, index))
        const current = open!
        const content = current.item.content as Payload[]
        const part = outputText("")
        content.push(part)
        const state: Block = { kind: "text", item: current.item, outputIndex: current.outputIndex, contentIndex: content.length - 1, text: "", signature: "" }
        blocks.set(index, state)
        events.push(emit("response.content_part.added", { item_id: current.item.id, output_index: current.outputIndex, content_index: state.contentIndex, part: outputText("") }))
        if (typeof block.text === "string" && block.text) events.push(...textDelta(state, block.text))
        return events
      }
      case "thinking": {
        const events = addItem(reasoningItem(core, index))
        const current = open!
        const part = { type: "summary_text", text: "" }
        current.item.summary = [part]
        const state: Block = { kind: "thinking", item: current.item, outputIndex: current.outputIndex, contentIndex: 0, text: "", signature: "" }
        blocks.set(index, state)
        events.push(emit("response.reasoning_summary_part.added", { item_id: current.item.id, output_index: current.outputIndex, summary_index: 0, part: { type: "summary_text", text: "" } }))
        if (typeof block.thinking === "string" && block.thinking) events.push(...thinkingDelta(state, block.thinking))
        if (typeof block.signature === "string") state.signature = block.signature
        return events
      }
      case "redacted_thinking": {
        if (typeof block.data !== "string") throw new UnsupportedFeatureError("content_block.data")
        const events = addItem({ ...reasoningItem(core, index), encrypted_content: REDACTED_PREFIX + block.data })
        blocks.set(index, { kind: "redacted", item: open!.item, outputIndex: open!.outputIndex, contentIndex: 0, text: "", signature: "" })
        return events
      }
      case "tool_use": {
        if (typeof block.id !== "string" || typeof block.name !== "string") throw new UnsupportedFeatureError("content_block")
        const events = addItem(functionCallItem(block.id, block.name))
        const state: Block = { kind: "tool", item: open!.item, outputIndex: open!.outputIndex, contentIndex: 0, text: "", signature: "" }
        blocks.set(index, state)
        if (isRecord(block.input) && Object.keys(block.input).length) events.push(...argumentsDelta(state, JSON.stringify(block.input)))
        return events
      }
      default:
        throw new UnsupportedFeatureError("content_block.type")
    }
  }

  const textDelta = (state: Block, delta: string): Payload[] => {
    state.text += delta
    ;(state.item.content as Payload[])[state.contentIndex]!.text = state.text
    return [emit("response.output_text.delta", { item_id: state.item.id, output_index: state.outputIndex, content_index: state.contentIndex, delta, logprobs: [] })]
  }

  const thinkingDelta = (state: Block, delta: string): Payload[] => {
    state.text += delta
    ;(state.item.summary as Payload[])[0]!.text = state.text
    return [emit("response.reasoning_summary_text.delta", { item_id: state.item.id, output_index: state.outputIndex, summary_index: 0, delta })]
  }

  const argumentsDelta = (state: Block, delta: string): Payload[] => {
    state.text += delta
    state.item.arguments = state.text
    return [emit("response.function_call_arguments.delta", { item_id: state.item.id, output_index: state.outputIndex, delta })]
  }

  const applyDelta = (index: number, delta: Payload): Payload[] => {
    const state = blocks.get(index)
    if (!state) throw new Error(`Messages stream delta for unknown content block ${index}`)
    if (delta.type === "citations_delta") {
      options.onDropped?.("content_block_delta.delta.citation")
      return []
    }
    const kind = typeof delta.type === "string" && Object.hasOwn(DELTA_KINDS, delta.type) ? DELTA_KINDS[delta.type] : undefined
    if (!kind) throw new UnsupportedFeatureError("content_block_delta.delta.type")
    if (kind !== state.kind) throw new Error(`Messages stream sent ${String(delta.type)} to a ${state.kind} block`)
    if (delta.type === "text_delta" && typeof delta.text === "string") return textDelta(state, delta.text)
    if (delta.type === "thinking_delta" && typeof delta.thinking === "string") return thinkingDelta(state, delta.thinking)
    if (delta.type === "signature_delta" && typeof delta.signature === "string") state.signature += delta.signature
    if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && delta.partial_json) return argumentsDelta(state, delta.partial_json)
    return []
  }

  const stopBlock = (index: number): Payload[] => {
    const state = blocks.get(index)
    if (!state) throw new Error(`Messages stream stopped unknown content block ${index}`)
    blocks.delete(index)
    const where = { item_id: state.item.id, output_index: state.outputIndex }
    switch (state.kind) {
      case "text":
        return [
          emit("response.output_text.done", { ...where, content_index: state.contentIndex, text: state.text, logprobs: [] }),
          emit("response.content_part.done", { ...where, content_index: state.contentIndex, part: outputText(state.text) }),
        ]
      case "thinking":
        if (state.signature) state.item.encrypted_content = state.signature
        return [
          emit("response.reasoning_summary_text.done", { ...where, summary_index: 0, text: state.text }),
          emit("response.reasoning_summary_part.done", { ...where, summary_index: 0, part: { type: "summary_text", text: state.text } }),
        ]
      case "tool": {
        state.item.arguments = state.text || "{}"
        return [emit("response.function_call_arguments.done", { ...where, arguments: state.item.arguments })]
      }
      case "redacted":
        return []
    }
  }

  const fail = (error: Payload): Payload => {
    if (open) open.item.status = "incomplete"
    open = undefined
    return emit("response.failed", { response: snapshot("failed", output, { error }) })
  }

  const translator = {
    push,
    finished: false,
    end: () => [fail({ code: "server_error", message: "Messages stream ended before message_stop" })],
  }
  return translator

  function push(event: Payload): readonly Payload[] {
    switch (event.type) {
      case "message_start": {
        const message = isRecord(event.message) ? event.message : {}
        if (started) throw new Error("Messages stream sent message_start twice")
        if (typeof message.id !== "string") throw new UnsupportedFeatureError("message_start.message.id")
        started = true
        core = idCore(message.id)
        id = `resp_${core}`
        model = message.model
        mergeUsage(usage, message.usage)
        return [
          emit("response.created", { response: snapshot("in_progress", []) }),
          emit("response.in_progress", { response: snapshot("in_progress", []) }),
        ]
      }
      case "content_block_start":
        requireStart(started, event.type)
        return startBlock(blockIndexOf(event), isRecord(event.content_block) ? event.content_block : {})
      case "content_block_delta":
        requireStart(started, event.type)
        return applyDelta(blockIndexOf(event), isRecord(event.delta) ? event.delta : {})
      case "content_block_stop":
        requireStart(started, event.type)
        return stopBlock(blockIndexOf(event))
      case "message_delta": {
        requireStart(started, event.type)
        const delta = isRecord(event.delta) ? event.delta : {}
        if (delta.stop_reason !== undefined) stopReason = delta.stop_reason
        if (delta.stop_sequence !== undefined && delta.stop_sequence !== null) options.onDropped?.("message_delta.delta.stop_sequence")
        mergeUsage(usage, event.usage)
        return EMPTY
      }
      case "message_stop": {
        requireStart(started, event.type)
        const out: Payload[] = []
        // A block cut off without content_block_stop still ends its item.
        for (const blockIndex of blocks.keys()) out.push(...stopBlock(blockIndex))
        const end = finish(stopReason, options)
        out.push(...closeOpen(end.status))
        translator.finished = true
        out.push(emit(`response.${end.status}`, { response: snapshot(end.status, output, { incompleteDetails: end.incompleteDetails }) }))
        return out
      }
      case "error":
        translator.finished = true
        return [fail(errorObject(event.error))]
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
