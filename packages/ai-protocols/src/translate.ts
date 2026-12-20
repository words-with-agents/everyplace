import { batchesOf, fromBatches } from "./batches.ts"
import { UnsupportedFeatureError, type Payload, type Protocol, type TranslateOptions } from "./contract.ts"
import type { GeminiRequest, GeminiResponse, GeminiStreamEvent } from "./gemini.ts"
import type { PiRequest, PiResponse, PiStreamEvent } from "./pi.ts"
import * as pi from "./pi/index.ts"
import * as gemini from "./gemini/index.ts"
import type { MessagesError, MessagesRequest, MessagesResponse, MessagesStreamEvent } from "./messages.ts"
import type { ResponsesRequest, ResponsesResponse, ResponsesStreamEvent } from "./responses.ts"
import { TruncatedStreamError } from "./sse.ts"
import * as m2r from "./m2r/index.ts"
import * as r2m from "./r2m/index.ts"

export { UnsupportedFeatureError } from "./contract.ts"
export type { Payload, Protocol, TranslateOptions } from "./contract.ts"
export { TruncatedStreamError } from "./sse.ts"

export interface ProtocolShapes {
  gemini: { request: GeminiRequest, response: GeminiResponse, event: GeminiStreamEvent }
  pi: { request: PiRequest, response: PiResponse, event: PiStreamEvent }
  messages: { request: MessagesRequest, response: MessagesResponse | MessagesError, event: MessagesStreamEvent }
  responses: { request: ResponsesRequest, response: ResponsesResponse, event: ResponsesStreamEvent }
}

export type RequestOf<P extends Protocol> = ProtocolShapes[P]["request"]
export type ResponseOf<P extends Protocol> = ProtocolShapes[P]["response"]
export type StreamEventOf<P extends Protocol> = ProtocolShapes[P]["event"]

// Messages blocks are the common representation. Each adapter owns its two directions.
const adapters = {
  gemini,
  pi,
  responses: {
    toMessagesRequest: r2m.request,
    fromMessagesRequest: m2r.request,
    toMessagesResponse: m2r.response,
    fromMessagesResponse: r2m.response,
    toMessagesStream: m2r.stream,
    fromMessagesStream: r2m.stream,
  },
}

// Pi stores the upstream API on assistant messages, including turns in replayed history.
function destinationOptions(from: Protocol, to: Protocol, options?: TranslateOptions): TranslateOptions | undefined {
  if (to !== "pi" || options?.pi || from === "messages") return options
  const metadata = from === "gemini"
    ? { api: "google-generative-ai", provider: "google" }
    : { api: "openai-responses", provider: "openai" }
  return { ...options, pi: metadata }
}

function sameProtocol(from: Protocol, to: Protocol): boolean {
  for (const protocol of [from, to]) {
    if (protocol !== "messages" && !Object.hasOwn(adapters, protocol)) throw new TypeError(`Unknown protocol: ${String(protocol)}`)
  }
  return from === to
}

/**
 * Translates a request body sent in `from` into the body `to` expects.
 * When both protocols match, the payload comes back untouched, unknown fields included.
 */
export function translateRequest<F extends Protocol, T extends Protocol>(from: F, to: T, payload: RequestOf<F>, options?: TranslateOptions): RequestOf<T>
export function translateRequest(from: Protocol, to: Protocol, payload: Payload, options?: TranslateOptions): Payload
export function translateRequest(from: Protocol, to: Protocol, payload: Payload, options?: TranslateOptions): Payload {
  if (sameProtocol(from, to)) return payload
  const body = from === "messages" ? payload : adapters[from].toMessagesRequest(payload, options, to)
  if (to === "messages" && body.max_tokens === undefined) throw new UnsupportedFeatureError("max_tokens")
  if ((from === "gemini" || from === "pi") && (to === "messages" || to === "responses") && !body.model) {
    throw new UnsupportedFeatureError("model")
  }
  return to === "messages" ? body : adapters[to].fromMessagesRequest(body, destinationOptions(from, to, options))
}

/** Translates a complete, non-streaming response body written in `from` into `to`. */
export function translateResponse<F extends Protocol, T extends Protocol>(from: F, to: T, payload: ResponseOf<F>, options?: TranslateOptions): ResponseOf<T>
export function translateResponse(from: Protocol, to: Protocol, payload: Payload, options?: TranslateOptions): Payload
export function translateResponse(from: Protocol, to: Protocol, payload: Payload, options?: TranslateOptions): Payload {
  if (sameProtocol(from, to)) return payload
  const body = from === "messages" ? payload : adapters[from].toMessagesResponse(payload, options)
  return to === "messages" ? body : adapters[to].fromMessagesResponse(body, destinationOptions(from, to, options))
}

export interface TranslateStreamOptions<T extends Protocol = Protocol> extends TranslateOptions {
  /** Called for each translated event before it is emitted, without breaking stream batching. */
  onEvent?: (event: StreamEventOf<T>) => void
  /** Return `"eof"` to treat a source read or decode error as stream end so the translator emits its failure event. */
  onSourceError?: (error: unknown) => "eof" | void
}

/** Translates stream events written in `from` into `to`, one event at a time. */
export function translateStream<F extends Protocol, T extends Protocol>(from: F, to: T, events: AsyncIterable<StreamEventOf<F>>, options?: TranslateStreamOptions<T>): AsyncIterable<StreamEventOf<T>>
export function translateStream(from: Protocol, to: Protocol, events: AsyncIterable<Payload>, options?: TranslateStreamOptions): AsyncIterable<Payload>
export function translateStream(from: Protocol, to: Protocol, events: AsyncIterable<Payload>, options?: TranslateStreamOptions): AsyncIterable<Payload> {
  const onEvent = options?.onEvent as ((event: Payload) => void) | undefined
  const onSourceError = options?.onSourceError
  if (sameProtocol(from, to)) {
    const source = onSourceError ? fromBatches(signal => untilEnded(events, signal, onSourceError, "relay")) : events
    return onEvent ? observeBatches(source, onEvent) : source
  }
  const source = fromBatches(signal => untilEnded(events, signal, onSourceError, "translate"))
  const blocks = from === "messages" ? source : adapters[from].toMessagesStream(source, options)
  const translated = to === "messages" ? blocks : adapters[to].fromMessagesStream(blocks, destinationOptions(from, to, options))
  return onEvent ? observeBatches(translated, onEvent) : translated
}

function observeBatches(events: AsyncIterable<Payload>, onEvent: (event: Payload) => void): AsyncGenerator<Payload> {
  function* observe(batch: Iterable<Payload>) {
    for (const event of batch) {
      onEvent(event)
      yield event
    }
  }
  return fromBatches(async function* (signal) {
    for await (const batch of batchesOf(events, signal)) yield observe(batch)
  })
}

// Translators turn premature EOF into the destination protocol's failure event.
async function* untilEnded(events: AsyncIterable<Payload>, signal: AbortSignal | undefined, onSourceError: TranslateStreamOptions["onSourceError"], mode: "relay" | "translate") {
  if (!onSourceError) {
    try {
      yield* batchesOf(events, signal)
    } catch (error) {
      if (!(error instanceof TruncatedStreamError)) throw error
    }
    return
  }
  let stopped = false
  const swallow = (error: unknown) => !signal?.aborted
    && ((mode === "translate" && error instanceof TruncatedStreamError) || onSourceError(error) === "eof")
  const batches = batchesOf(events, signal)
  try {
    for await (const batch of batches) {
      yield safeBatch(batch)
      if (stopped) {
        await batches.return?.(undefined)
        return
      }
    }
  } catch (error) {
    if (!swallow(error)) throw error
  }

  function* safeBatch(batch: Iterable<Payload>) {
    try {
      yield* batch
    } catch (error) {
      if (!swallow(error)) throw error
      stopped = true
    }
  }
}
