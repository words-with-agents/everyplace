import type { Payload, TranslateOptions } from "./contract.ts"
import { isRecord } from "./fields.ts"

export function requireStart(started: boolean, type: unknown): void {
  if (!started) throw new Error(`Messages stream sent ${String(type)} before message_start`)
}

export function blockIndexOf(event: Payload): number {
  if (typeof event.index !== "number") throw new Error(`Messages stream ${String(event.type)} has no index`)
  return event.index
}

export function updateStopReason(event: Payload, previous: unknown, options: TranslateOptions): unknown {
  const delta = isRecord(event.delta) ? event.delta : {}
  const reason = delta.stop_reason === undefined ? previous : delta.stop_reason
  if (delta.stop_sequence !== undefined && delta.stop_sequence !== null) options.onDropped?.("message_delta.delta.stop_sequence")
  return reason
}
