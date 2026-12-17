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

/** Translates stream events written in `from` into `to`, one event at a time. */
export function translateStream<F extends Protocol, T extends Protocol>(from: F, to: T, events: AsyncIterable<StreamEventOf<F>>, options?: TranslateOptions): AsyncIterable<StreamEventOf<T>>
export function translateStream(from: Protocol, to: Protocol, events: AsyncIterable<Payload>, options?: TranslateOptions): AsyncIterable<Payload>
export function translateStream(from: Protocol, to: Protocol, events: AsyncIterable<Payload>, options?: TranslateOptions): AsyncIterable<Payload> {
  if (sameProtocol(from, to)) return events
  const source = fromBatches(signal => untilTruncated(events, signal))
  const blocks = from === "messages" ? source : adapters[from].toMessagesStream(source, options)
  return to === "messages" ? blocks : adapters[to].fromMessagesStream(blocks, destinationOptions(from, to, options))
}

// Translators turn premature EOF into the destination protocol's failure event.
async function* untilTruncated(events: AsyncIterable<Payload>, signal?: AbortSignal) {
  try {
    yield* batchesOf(events, signal)
  } catch (error) {
    if (!(error instanceof TruncatedStreamError)) throw error
  }
}
