export const turnStateHeader = "x-codex-turn-state"

const maxObservedBytes = 1024 * 1024

type LimitError = { code?: string, type?: string, resets_at?: number, resets_in_seconds?: number }
export type OnLimit = (resetAt?: number) => void

function observeLimit(event: LimitError & { status?: number, error?: LimitError, response?: { error?: LimitError } }, onLimit?: OnLimit) {
  if (!onLimit || !event || (event.status != null && event.status !== 429)) return
  const error = event.type === "response.failed" ? event.response?.error
    : event.type === "error" ? event.error ?? event : !event.type ? event.error : undefined
  if (error?.type !== "usage_limit_reached" && error?.code !== "usage_limit_reached") return
  const at = error.resets_at
  const seconds = error.resets_in_seconds
  onLimit(typeof at === "number" ? at * 1000 : typeof seconds === "number" ? Date.now() + seconds * 1000 : undefined)
}

/** Observe complete upstream text messages without buffering or changing the relayed frames. */
export function observeWebSocketTurnState(bind: (state: string) => void, onLimit?: OnLimit) {
  const header = Buffer.alloc(10)
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let headerBytes = 0
  let remaining = 0
  let opcode = 0
  let final = false
  let observing = true
  let message: Buffer | undefined
  let size = 0

  return (chunk: Buffer) => {
    let offset = 0
    while (observing && offset < chunk.length) {
      if (remaining === 0) {
        if (headerBytes < 2) {
          const count = chunk.copy(header, headerBytes, offset, offset + 2 - headerBytes)
          headerBytes += count
          offset += count
          if (headerBytes < 2) return
        }
        const lengthCode = header[1] & 0x7f
        const needed = lengthCode === 127 ? 10 : lengthCode === 126 ? 4 : 2
        const count = chunk.copy(header, headerBytes, offset, offset + needed - headerBytes)
        headerBytes += count
        offset += count
        if (headerBytes < needed) return
        const length = lengthCode === 127 ? Number(header.readBigUInt64BE(2)) : lengthCode === 126 ? header.readUInt16BE(2) : lengthCode
        if ((header[0] & 0x70) || (header[1] & 0x80) || !Number.isSafeInteger(length)) {
          observing = false
          message = undefined
          return
        }
        opcode = header[0] & 0x0f
        final = !!(header[0] & 0x80)
        remaining = length
        headerBytes = 0
        if (opcode === 1) {
          message = Buffer.alloc(0)
          size = 0
        } else if (opcode === 2) message = undefined
        if (opcode <= 1 && length > maxObservedBytes - size) message = undefined
      }

      const count = Math.min(remaining, chunk.length - offset)
      if (message && opcode <= 1) {
        if (size + count > message.length) {
          const grown = Buffer.allocUnsafe(Math.min(maxObservedBytes, Math.max(message.length * 2, size + count)))
          message.copy(grown, 0, 0, size)
          message = grown
        }
        chunk.copy(message, size, offset, offset + count)
        size += count
      }
      remaining -= count
      offset += count
      if (remaining === 0 && final && opcode <= 1 && message) {
        const complete = message.subarray(0, size)
        message = undefined
        let event
        try {
          event = JSON.parse(decoder.decode(complete))
        } catch {
          continue
        }
        observeLimit(event, onLimit)
        if (event?.type !== "response.metadata" || !event.headers || typeof event.headers !== "object") continue
        const value = Object.entries(event.headers).find(([name]) => name.toLowerCase() === turnStateHeader)?.[1]
        const state = Array.isArray(value) ? value[0] : value
        if (typeof state === "string" && state.trim()) bind(state.trim())
      }
    }
  }
}

export function trackResponseIds(response: Response, bind: (id: string) => void, onLimit?: OnLimit): Response {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) return response
  const sse = type === "text/event-stream"
  const decoder = new TextDecoder()
  let pending = ""
  let oversized = false
  function record(data: string) {
    let event
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    observeLimit(event, onLimit)
    if (!response.ok) return
    const id = sse ? event?.response?.id : event?.id
    if (typeof id === "string" && id && (!sse || event.type === "response.created" || event.type === "response.completed")) bind(id)
  }
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      if (sse) {
        const events = pending.split(/\r?\n\r?\n/)
        pending = events.pop()!
        for (const event of events) {
          if (!oversized && event.length <= maxObservedBytes) {
            record(event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n"))
          }
          oversized = false
        }
      }
      if (pending.length > maxObservedBytes || oversized) {
        oversized = true
        pending = sse ? pending.slice(-3) : ""
      }
      controller.enqueue(chunk)
    },
    flush() {
      if (!sse && !oversized) record(pending + decoder.decode())
    },
  }))
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

export async function discardLimitResponse(response: Response, onLimit: OnLimit) {
  const tracked = trackResponseIds(response, () => {}, onLimit)
  if (tracked === response) return response.body?.cancel()
  let bytes = 0
  await tracked.body!.pipeTo(new WritableStream<Uint8Array>({
    write(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > maxObservedBytes) controller.error()
    },
  })).catch(() => {})
}
