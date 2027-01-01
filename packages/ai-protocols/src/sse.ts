import { fromSource, openBatches, type BatchStream, type LazyBatch } from "./batches.ts"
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
 * V8 keeps a whole chunk alive while a substring of it is in use. Copies a short string
 * taken from a large chunk. Unlike a UTF-8 round trip, this preserves lone surrogates.
 */
function detach(value: string, chunkLength: number): string {
  return chunkLength > 16_384 && value.length > 0 && value.length < 1024 ? value.split("").join("") : value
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
    this.#line = detach(this.#line + text.slice(start), text.length)
    // Once per chunk rather than per line, which would slow chunks with many small events.
    if (this.#lastId !== undefined) this.#lastId = detach(this.#lastId, text.length)
    this.#event = detach(this.#event, text.length)
    if (this.#data !== undefined) this.#data = detach(this.#data, text.length)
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
  const signal = options.signal
  const stream = openEventBatches(source, signal)
  try {
    for (;;) {
      const batch = await stream.next()
      if (!batch) break
      for (let i = 0; i < batch.length; i++) {
        if (signal?.aborted) throw signal.reason
        yield batch[i]!
      }
    }
  } finally {
    await stream.close()
  }
}

/**
 * Reads an SSE body into JSON events. Comments are skipped,
 * as is a `[DONE]` sentinel some servers append.
 */
export function decodeEvents(protocol: keyof typeof terminalEvents | "gemini", source: EventStreamSource, options: DecodeOptions = {}): AsyncGenerator<Payload> {
  return fromSource(cancel => createDecodedSource(protocol, source, options, cancel))
}

function createDecodedSource(
  protocol: keyof typeof terminalEvents | "gemini",
  source: EventStreamSource,
  options: DecodeOptions,
  cancel: AbortSignal | undefined,
): BatchStream {
  const signal = cancel && options.signal ? AbortSignal.any([cancel, options.signal]) : cancel ?? options.signal
  const rawStream = openEventBatches(source, signal)
  const prefilter = options.prefilter
  const requireTerminal = options.requireTerminal !== false
  const isGemini = protocol === "gemini"
  const terminal = isGemini ? undefined : terminalEvents[protocol]
  let ended = false
  let finished = false
  let items: ServerSentEvent[] = []
  let index = 0

  const cursor: LazyBatch = {
    checkAbort() {
      if (signal?.aborted) throw signal.reason
    },
    next(): Payload | undefined {
      while (index < items.length) {
        const message = items[index++]!
        if (signal?.aborted) throw signal.reason
        if (message.data === "[DONE]" || prefilter?.(message.data, message.event) === false) continue
        const event = parseEventData(message)
        if (!ended) {
          ended = isGemini
            ? isGeminiTerminal(event)
            : typeof event.type === "string" && terminal!.has(event.type)
        }
        return event
      }
      return undefined
    },
  }

  return {
    async next(): Promise<LazyBatch | undefined> {
      if (finished) return undefined
      const batch = await rawStream.next()
      if (batch) {
        items = batch
        index = 0
        return cursor
      }
      finished = true
      if (!ended && requireTerminal) {
        throw new TruncatedStreamError(`${protocol} stream ended before its final event`)
      }
      return undefined
    },
    close(): Promise<void> {
      return rawStream.close()
    },
  }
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

// Cache validated single-line event types so the streaming hot path skips repeated scans.
const safeEventTypes = new Set<string>()

function formatJsonEvent(event: Payload): string {
  // JSON.stringify always escapes CR and LF, so serialized payloads are always single-line.
  const data = JSON.stringify(event)
  const type = event.type
  if (typeof type === "string") {
    if (!safeEventTypes.has(type)) {
      singleLine("event", type)
      if (safeEventTypes.size < 256) safeEventTypes.add(type)
    }
    return `event: ${type}\ndata: ${data}\n\n`
  }
  return `data: ${data}\n\n`
}

/** Formats the JSON events completed by one input chunk together. */
export async function* encodeEvents(events: AsyncIterable<Payload>, signal?: AbortSignal): AsyncGenerator<string> {
  const stream = openBatches(events, signal)
  try {
    for (;;) {
      const batch = await stream.next()
      if (!batch) break
      let text = ""
      try {
        for (let event = batch.next(); event !== undefined; event = batch.next()) {
          text += formatJsonEvent(event)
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
  } finally {
    await stream.close()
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
  if (!isRecord(value)) {
    throw new TypeError(`Expected a JSON object in ${message.event ?? "message"} event`)
  }
  if (value.type === undefined && message.event) value.type = message.event
  return value
}

function singleLine(field: string, value: string): string {
  if (value.includes("\n") || value.includes("\r")) throw new TypeError(`Event ${field} cannot contain a line break`)
  return value
}

interface RawSseStream {
  next(): Promise<ServerSentEvent[] | undefined>
  close(): Promise<void>
}

function openEventBatches(source: EventStreamSource, signal: AbortSignal | undefined): RawSseStream {
  return "getReader" in source ? openReadableSse(source, signal) : openIterableSse(source, signal)
}

function openReadableSse(source: ReadableStream<Uint8Array>, signal: AbortSignal | undefined): RawSseStream {
  const parser = new EventStreamParser()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let done = false
  let flushed = false
  let finished = false
  let closed = false
  let cancelled: Promise<void> | undefined

  const onAbort = () => {
    if (signal && reader && !done && !cancelled) {
      cancelled = reader.cancel(signal.reason)
      cancelled.catch(() => {})
    }
  }

  return {
    async next(): Promise<ServerSentEvent[] | undefined> {
      if (finished) return undefined
      if (!reader) {
        reader = source.getReader()
        if (signal) {
          if (signal.aborted) {
            onAbort()
            throw signal.reason
          }
          signal.addEventListener("abort", onAbort, { once: true })
        }
      }
      while (!done) {
        if (signal?.aborted) throw signal.reason
        let result: ReadableStreamReadResult<Uint8Array>
        try {
          result = await reader.read()
        } catch (error) {
          done = true
          // A rejected read leaves the stream errored; cancel() would reject with the same error.
          cancelled = undefined
          if (signal?.aborted) throw signal.reason
          throw error
        }
        if (signal?.aborted) throw signal.reason
        done = result.done
        if (result.value !== undefined) {
          const batch = parser.feed(decoder.decode(result.value, { stream: true }))
          if (batch.length > 0) return batch
        }
      }
      if (!flushed) {
        flushed = true
        const last = parser.feed(decoder.decode())
        if (last.length > 0) return last
      }
      finished = true
      parser.finish()
      return undefined
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      signal?.removeEventListener("abort", onAbort)
      if (!reader) return
      if (!done && !cancelled) cancelled = reader.cancel(signal?.reason)
      reader.releaseLock()
      if (cancelled) await cancelled
    },
  }
}

function openIterableSse(source: AsyncIterable<Uint8Array | string>, signal: AbortSignal | undefined): RawSseStream {
  const parser = new EventStreamParser()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let iterator: AsyncIterator<Uint8Array | string> | undefined
  let done = false
  let flushed = false
  let finished = false
  let closed = false
  let pendingNext = false

  let resolvePending: ((value: IteratorResult<Uint8Array | string>) => void) | undefined
  let rejectPending: ((reason: unknown) => void) | undefined
  const onResolve = (value: IteratorResult<Uint8Array | string>) => {
    pendingNext = false
    const resolve = resolvePending
    resolvePending = undefined
    rejectPending = undefined
    resolve?.(value)
  }
  const onReject = (error: unknown) => {
    pendingNext = false
    if (!signal?.aborted) done = true
    const reject = rejectPending
    resolvePending = undefined
    rejectPending = undefined
    reject?.(error)
  }
  const onAbort = () => {
    const reject = rejectPending
    resolvePending = undefined
    rejectPending = undefined
    if (signal) reject?.(signal.reason)
  }

  return {
    async next(): Promise<ServerSentEvent[] | undefined> {
      if (finished) return undefined
      if (!iterator) {
        if (signal?.aborted) throw signal.reason
        iterator = source[Symbol.asyncIterator]()
        signal?.addEventListener("abort", onAbort, { once: true })
      }
      while (!done) {
        if (signal?.aborted) throw signal.reason
        let result: IteratorResult<Uint8Array | string>
        if (signal) {
          const nextPromise = iterator.next()
          pendingNext = true
          if (signal.aborted) {
            nextPromise.then(onResolve, onReject)
            throw signal.reason
          }
          result = await new Promise<IteratorResult<Uint8Array | string>>((resolve, reject) => {
            resolvePending = resolve
            rejectPending = reject
            nextPromise.then(onResolve, onReject)
          })
          if (signal.aborted) throw signal.reason
        } else {
          pendingNext = true
          try {
            result = await iterator.next()
          } catch (error) {
            done = true
            throw error
          } finally {
            pendingNext = false
          }
        }
        done = result.done === true
        if (!done) {
          const chunk = result.value
          const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
          const batch = parser.feed(text)
          if (batch.length > 0) return batch
        }
      }
      if (!flushed) {
        flushed = true
        const last = parser.feed(decoder.decode())
        if (last.length > 0) return last
      }
      finished = true
      parser.finish()
      return undefined
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      signal?.removeEventListener("abort", onAbort)
      resolvePending = undefined
      rejectPending = undefined
      if (!iterator || done) return
      // A source still busy with next() would hold return() until that settles, so do not wait for it.
      if (pendingNext) iterator.return?.()?.catch(() => {})
      else await iterator.return?.()
    },
  }
}
