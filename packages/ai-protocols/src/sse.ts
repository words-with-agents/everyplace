import { batchesOf, fromBatches } from "./batches.ts"
import { isRecord } from "./fields.ts"
import type { Payload } from "./contract.ts"

/** One dispatched server-sent event, as defined by the WHATWG event stream format. */
export interface ServerSentEvent {
  event?: string
  data: string
  id?: string
  retry?: number
}

/** A byte stream such as `fetch().body`, or any async source of bytes or text chunks. */
export type EventStreamSource = ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>

export interface ReadOptions {
  signal?: AbortSignal
}

export interface DecodeOptions extends ReadOptions {
  /** Throw `TruncatedStreamError` when the body ends before the protocol's final event. Defaults to `true`. */
  requireTerminal?: boolean
  /** Return false to skip a frame before JSON parsing. Allow terminal events through when requireTerminal is enabled. */
  prefilter?: (data: string, event?: string) => boolean
}

/** The body ended in the middle of an event, or before the protocol's final event. */
export class TruncatedStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TruncatedStreamError"
  }
}

const terminalEvents = {
  messages: new Set(["message_stop", "error"]),
  responses: new Set(["response.completed", "response.failed", "response.incomplete", "error"]),
}

/**
 * Incremental event stream parser. Feed it text in chunks of any size; it returns
 * the events each chunk completes and keeps partial lines for the next call.
 */
export class EventStreamParser {
  #line = ""
  #data: string | undefined
  #event = ""
  #lastId: string | undefined
  #retry: number | undefined
  #skipLineFeed = false
  #started = false

  feed(text: string): ServerSentEvent[] {
    if (text === "") return []
    if (!this.#started) {
      this.#started = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    const events: ServerSentEvent[] = []
    let start = 0
    if (this.#skipLineFeed && text[0] === "\n") start = 1
    this.#skipLineFeed = false
    // Keep both cursors so LF-only streams scan for a missing CR just once per chunk.
    let lf = text.indexOf("\n", start)
    let cr = text.indexOf("\r", start)
    while (lf !== -1 || cr !== -1) {
      const end = cr !== -1 && (lf === -1 || cr < lf) ? cr : lf
      const line = this.#line + text.slice(start, end)
      this.#line = ""
      const event = this.#processLine(line)
      if (event) events.push(event)
      start = end + 1
      if (end === cr) {
        this.#skipLineFeed = start === text.length
        if (lf === start) start++
        cr = text.indexOf("\r", start)
      }
      if (lf !== -1 && lf < start) lf = text.indexOf("\n", start)
    }
    this.#line += text.slice(start)
    return events
  }

  /** Call once the body has ended. Throws when an event was cut off. */
  finish(): void {
    if (this.#data !== undefined || (this.#line.length > 0 && !this.#line.startsWith(":"))) {
      throw new TruncatedStreamError("Event stream ended in the middle of an event")
    }
  }

  #processLine(line: string): ServerSentEvent | undefined {
    if (line === "") return this.#dispatch()
    if (line.startsWith(":")) return undefined
    const colon = line.indexOf(":")
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "data") this.#data = this.#data === undefined ? value : this.#data + "\n" + value
    else if (field === "event") this.#event = value
    else if (field === "id" && !value.includes("\0")) this.#lastId = value
    else if (field === "retry" && /^\d+$/.test(value)) this.#retry = Number(value)
    return undefined
  }

  #dispatch(): ServerSentEvent | undefined {
    const data = this.#data
    const event = this.#event
    this.#data = undefined
    this.#event = ""
    if (data === undefined) return undefined
    const dispatched: ServerSentEvent = { data }
    if (event) dispatched.event = event
    if (this.#lastId !== undefined) dispatched.id = this.#lastId
    if (this.#retry !== undefined) dispatched.retry = this.#retry
    return dispatched
  }
}

/** Reads server-sent events from a byte stream, decoding UTF-8 across chunk boundaries. */
export async function* readEventStream(source: EventStreamSource, options: ReadOptions = {}): AsyncGenerator<ServerSentEvent> {
  for await (const batch of readBatches(source, options.signal)) {
    for (const event of batch) {
      options.signal?.throwIfAborted()
      yield event
    }
  }
}

async function* readBatches(source: EventStreamSource, signal?: AbortSignal) {
  const parser = new EventStreamParser()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  for await (const chunk of readChunks(source, signal)) {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
    const batch = parser.feed(text)
    if (batch.length) yield batch
  }
  const last = parser.feed(decoder.decode())
  if (last.length) yield last
  parser.finish()
}

/**
 * Reads an SSE body into JSON events. Comments are skipped,
 * as is a `[DONE]` sentinel some servers append.
 */
export function decodeEvents(protocol: keyof typeof terminalEvents | "gemini", source: EventStreamSource, options: DecodeOptions = {}): AsyncGenerator<Payload> {
  return fromBatches(async function* (cancel) {
    const signal = cancel && options.signal ? AbortSignal.any([cancel, options.signal]) : cancel ?? options.signal
    let ended = false
    for await (const batch of readBatches(source, signal)) yield decode(batch)
    if (!ended && options.requireTerminal !== false) {
      throw new TruncatedStreamError(`${protocol} stream ended before its final event`)
    }

    function* decode(batch: ServerSentEvent[]) {
      for (const message of batch) {
        signal?.throwIfAborted()
        if (message.data === "[DONE]" || options.prefilter?.(message.data, message.event) === false) continue
        const event = parseEventData(message)
        ended ||= protocol === "gemini"
          ? isGeminiTerminal(event)
          : typeof event.type === "string" && terminalEvents[protocol].has(event.type)
        yield event
      }
    }
  })
}

function isGeminiTerminal(event: Payload): boolean {
  if (isRecord(event.error)) return true
  if (isRecord(event.promptFeedback) && event.promptFeedback.blockReason) return true
  return Array.isArray(event.candidates) && event.candidates.some(candidate =>
    isRecord(candidate) && typeof candidate.finishReason === "string" && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED")
}

/** Formats one event in the event stream format. Multiline data becomes several `data:` lines. */
export function encodeEvent(event: ServerSentEvent): string {
  let text = ""
  if (event.event !== undefined) text += `event: ${singleLine("event", event.event)}\n`
  if (event.id !== undefined) text += `id: ${singleLine("id", event.id)}\n`
  if (event.retry !== undefined) text += `retry: ${Math.trunc(event.retry)}\n`
  if (!event.data.includes("\n") && !event.data.includes("\r")) return `${text}data: ${event.data}\n\n`
  for (const line of event.data.split(/\r\n|\r|\n/)) text += `data: ${line}\n`
  return `${text}\n`
}

/** Formats a comment line, which clients ignore. Useful as a keep-alive. */
export function encodeComment(text = ""): string {
  return `${text.split(/\r\n|\r|\n/).map((line) => `:${line ? ` ${line}` : ""}\n`).join("")}\n`
}

/** Formats the JSON events completed by one input chunk together. */
export async function* encodeEvents(events: AsyncIterable<Payload>, signal?: AbortSignal): AsyncGenerator<string> {
  for await (const batch of batchesOf(events, signal)) {
    let text = ""
    try {
      for (const event of batch) {
        text += encodeEvent({ event: typeof event.type === "string" ? event.type : undefined, data: JSON.stringify(event) })
        if (text.length >= 16_384) {
          yield text
          text = ""
        }
      }
    } catch (error) {
      // A malformed frame must not discard earlier events from the same chunk.
      if (text) yield text
      throw error
    }
    if (text) yield text
  }
}

const encoder = new TextEncoder()

/** A UTF-8 event stream body for `new Response(body, { headers: { "content-type": "text/event-stream" } })`. */
export function toEventStream(events: AsyncIterable<Payload>): ReadableStream<Uint8Array> {
  const cancel = new AbortController()
  const iterator = encodeEvents(events, cancel.signal)
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next()
      if (next.done) controller.close()
      else controller.enqueue(encoder.encode(next.value))
    },
    async cancel(reason) {
      cancel.abort(reason)
      await iterator.return(reason)
    },
  }, { highWaterMark: 0 })
}

function parseEventData(message: ServerSentEvent): Payload {
  let value: unknown
  try {
    value = JSON.parse(message.data)
  }
  catch (cause) {
    throw new SyntaxError(`Invalid JSON in ${message.event ?? "message"} event`, { cause })
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`Expected a JSON object in ${message.event ?? "message"} event`)
  }
  const event = value as Payload
  if (event.type === undefined && message.event) event.type = message.event
  return event
}

function singleLine(field: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new TypeError(`Event ${field} cannot contain a line break`)
  return value
}

async function* readChunks(source: EventStreamSource, signal: AbortSignal | undefined): AsyncGenerator<Uint8Array | string> {
  if ("getReader" in source) {
    const reader = source.getReader()
    let done = false
    try {
      while (!done) {
        signal?.throwIfAborted()
        const result = await abortable(reader.read(), signal)
        done = result.done
        if (result.value !== undefined) yield result.value
      }
    }
    finally {
      const cancelled = !done && reader.cancel(signal?.reason)
      reader.releaseLock()
      if (cancelled) await cancelled
    }
    return
  }
  const iterator = source[Symbol.asyncIterator]()
  let done = false
  try {
    while (!done) {
      signal?.throwIfAborted()
      const result = await abortable(iterator.next(), signal)
      done = result.done === true
      if (!done) yield result.value
    }
  }
  finally {
    // A source still busy with next() would hold return() until that settles, so do not wait for it.
    if (!done) iterator.return?.()?.catch(() => {})
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}
