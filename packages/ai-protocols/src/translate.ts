import { catchBatches, observeBatches } from "./batches.ts"
import type { Payload, Protocol, TranslateOptions } from "./contract.ts"
import type { MessagesError, MessagesRequest, MessagesResponse, MessagesStreamEvent } from "./messages.ts"
import type { ResponsesRequest, ResponsesResponse, ResponsesStreamEvent } from "./responses.ts"
import { TruncatedStreamError } from "./sse.ts"
import * as m2r from "./m2r/index.ts"
import * as r2m from "./r2m/index.ts"

export { UnsupportedFeatureError } from "./contract.ts"
export type { Payload, Protocol, TranslateOptions } from "./contract.ts"
export { TruncatedStreamError } from "./sse.ts"

export interface ProtocolShapes {
  messages: { request: MessagesRequest, response: MessagesResponse | MessagesError, event: MessagesStreamEvent }
  responses: { request: ResponsesRequest, response: ResponsesResponse, event: ResponsesStreamEvent }
}

export type RequestOf<P extends Protocol> = ProtocolShapes[P]["request"]
export type ResponseOf<P extends Protocol> = ProtocolShapes[P]["response"]
export type StreamEventOf<P extends Protocol> = ProtocolShapes[P]["event"]

function sameProtocol(from: Protocol, to: Protocol): boolean {
  for (const protocol of [from, to]) {
    if (protocol !== "messages" && protocol !== "responses") throw new TypeError(`Unknown protocol: ${String(protocol)}`)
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
  return (to === "messages" ? r2m : m2r).request(payload, options)
}

/** Translates a complete, non-streaming response body written in `from` into `to`. */
export function translateResponse<F extends Protocol, T extends Protocol>(from: F, to: T, payload: ResponseOf<F>, options?: TranslateOptions): ResponseOf<T>
export function translateResponse(from: Protocol, to: Protocol, payload: Payload, options?: TranslateOptions): Payload
export function translateResponse(from: Protocol, to: Protocol, payload: Payload, options?: TranslateOptions): Payload {
  if (sameProtocol(from, to)) return payload
  return (from === "messages" ? r2m : m2r).response(payload, options)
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
    const source = onSourceError ? catchBatches(events, error => onSourceError(error) === "eof") : events
    return onEvent ? observeBatches(source, onEvent) : source
  }
  const source = catchBatches(events, swallowError(onSourceError))
  const translated = (from === "messages" ? r2m : m2r).stream(source, options)
  return onEvent ? observeBatches(translated, onEvent) : translated
}

// Translators turn premature EOF into the destination protocol's failure event.
function swallowError(onSourceError: TranslateStreamOptions["onSourceError"]): (error: unknown) => boolean {
  if (!onSourceError) return error => error instanceof TruncatedStreamError
  return error => error instanceof TruncatedStreamError || onSourceError(error) === "eof"
}
