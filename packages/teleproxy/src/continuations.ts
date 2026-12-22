export const turnStateHeader = "x-codex-turn-state"
// Without x-reasoning-included, Codex counts earlier reasoning twice and compacts too early.
export const codexResponseHeaders = [turnStateHeader, "x-reasoning-included"]

const maxObservedBytes = 1024 * 1024
// JSON can encode any character in an event name or limit code as a Unicode escape.
const unicodeEscape = "\\u"
const wsEscapeNeedle = Buffer.from(unicodeEscape)
const wsMetadataNeedle = Buffer.from("response.metadata")
const wsLimitNeedle = Buffer.from("usage_limit_reached")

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
  return error
}

// Only immediate JSON rejections can be rewritten. Keep the same observation cap as stream tracking.
export async function pinnedRejection(response: Response, onLimit: OnLimit, replacement: () => Response | undefined) {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (!response.body || type !== "application/json") return trackResponseIds(response, () => {}, onLimit)
  const reader = response.clone().body!.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxObservedBytes) {
      void reader.cancel().catch(() => {})
      return response
    }
    chunks.push(value)
  }
  let event
  try {
    event = JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    return response
  }
  const error = observeLimit(event, onLimit)
  return typeof error?.resets_at === "number" ? replacement() ?? response : response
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

  function inspect(complete: Buffer) {
    const relevant = complete.includes(wsMetadataNeedle)
      || (onLimit && complete.includes(wsLimitNeedle))
      || complete.includes(wsEscapeNeedle)
    if (!relevant) return
    let event
    try {
      event = JSON.parse(decoder.decode(complete))
    } catch {
      return
    }
    observeLimit(event, onLimit)
    if (event?.type !== "response.metadata" || !event.headers || typeof event.headers !== "object") return
    const value = Object.entries(event.headers).find(([name]) => name.toLowerCase() === turnStateHeader)?.[1]
    const state = Array.isArray(value) ? value[0] : value
    if (typeof state === "string" && state.trim()) bind(state.trim())
  }

  return (chunk: Buffer) => {
    let offset = 0
    while (observing && offset < chunk.length) {
      if (remaining === 0) {
        let b0: number, b1: number, length: number
        if (headerBytes === 0 && chunk.length - offset >= 2) {
          const lengthCode = chunk[offset + 1] & 0x7f
          const needed = lengthCode === 127 ? 10 : lengthCode === 126 ? 4 : 2
          if (chunk.length - offset >= needed) {
            b0 = chunk[offset]
            b1 = chunk[offset + 1]
            length = lengthCode === 127 ? Number(chunk.readBigUInt64BE(offset + 2)) : lengthCode === 126 ? chunk.readUInt16BE(offset + 2) : lengthCode
            offset += needed
          } else {
            headerBytes = chunk.copy(header, 0, offset)
            return
          }
        } else {
          if (headerBytes < 2) {
            const count = chunk.copy(header, headerBytes, offset, offset + 2 - headerBytes)
            headerBytes += count
            offset += count
            if (headerBytes < 2) return
          }
          const lengthCode = header[1] & 0x7f
          const needed = lengthCode === 127 ? 10 : lengthCode === 126 ? 4 : 2
          if (headerBytes < needed) {
            const count = chunk.copy(header, headerBytes, offset, offset + needed - headerBytes)
            headerBytes += count
            offset += count
            if (headerBytes < needed) return
          }
          b0 = header[0]
          b1 = header[1]
          length = lengthCode === 127 ? Number(header.readBigUInt64BE(2)) : lengthCode === 126 ? header.readUInt16BE(2) : lengthCode
          headerBytes = 0
        }
        if ((b0 & 0x70) || (b1 & 0x80) || !Number.isSafeInteger(length)) {
          observing = false
          message = undefined
          return
        }
        opcode = b0 & 0x0f
        final = !!(b0 & 0x80)
        remaining = length
        if (opcode === 1 && final && remaining <= chunk.length - offset) {
          message = undefined
          size = 0
          if (remaining <= maxObservedBytes) inspect(chunk.subarray(offset, offset + remaining))
          offset += remaining
          remaining = 0
          continue
        }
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
        inspect(complete)
      }
    }
  }
}

function findEventBoundary(text: string, from: number): [number, number] | undefined {
  let i = text.indexOf("\n", from)
  while (i !== -1) {
    const next = i + 1
    if (next < text.length) {
      const code = text.charCodeAt(next)
      if (code === 10) return [i > from && text.charCodeAt(i - 1) === 13 ? i - 1 : i, next + 1]
      if (code === 13 && next + 1 < text.length && text.charCodeAt(next + 1) === 10) {
        return [i > from && text.charCodeAt(i - 1) === 13 ? i - 1 : i, next + 2]
      }
    }
    i = text.indexOf("\n", next)
  }
  return undefined
}

export function trackResponseIds(response: Response, bind: (id: string) => void, onLimit?: OnLimit): Response {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) return response
  const sse = type === "text/event-stream"
  const ok = response.ok
  const decoder = new TextDecoder()
  const chunks: string[] = []
  let pendingLen = 0
  let tail = ""
  let oversized = false

  function record(data: string) {
    let event
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    observeLimit(event, onLimit)
    if (!ok) return
    const id = sse ? event?.response?.id : event?.id
    if (typeof id === "string" && id && (!sse || event.type === "response.created" || event.type === "response.completed")) bind(id)
  }

  function observeSseEvent(event: string) {
    if (event.length > maxObservedBytes) return
    const relevant = (onLimit && event.includes("usage_limit_reached"))
      || (ok && (event.includes("response.created") || event.includes("response.completed")))
      || ((ok || onLimit) && event.includes(unicodeEscape))
    if (!relevant) return
    record(event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n"))
  }

  function observeSse(text: string) {
    if (!text.length) return
    let cursor = 0
    if (tail.length) {
      const tailLen = tail.length
      const boundary = findEventBoundary(tail + text.slice(0, 3), 0)
      if (boundary) {
        const [start, end] = boundary
        if (!oversized) {
          const trim = tailLen - start
          if (trim >= 0) {
            if (pendingLen - trim <= maxObservedBytes) {
              const raw = chunks.length === 1 ? chunks[0] : chunks.join("")
              observeSseEvent(trim > 0 ? raw.slice(0, raw.length - trim) : raw)
            }
          } else {
            const extra = text.slice(0, -trim)
            if (pendingLen + extra.length <= maxObservedBytes) {
              chunks.push(extra)
              observeSseEvent(chunks.join(""))
            }
          }
        }
        chunks.length = 0
        pendingLen = 0
        oversized = false
        tail = ""
        cursor = end - tailLen
      }
    }

    for (;;) {
      const boundary = findEventBoundary(text, cursor)
      if (!boundary) break
      const [start, end] = boundary
      if (pendingLen > 0 || oversized) {
        if (!oversized && pendingLen + (start - cursor) <= maxObservedBytes) {
          if (start > cursor) chunks.push(text.slice(cursor, start))
          observeSseEvent(chunks.length === 1 ? chunks[0] : chunks.join(""))
        }
        chunks.length = 0
        pendingLen = 0
        oversized = false
        tail = ""
      } else {
        observeSseEvent(text.slice(cursor, start))
      }
      cursor = end
    }

    const rem = cursor === 0 ? text : text.slice(cursor)
    if (!rem.length) return
    tail = rem.length >= 3 ? rem.slice(-3) : (tail + rem).slice(-3)
    if (!oversized) {
      pendingLen += rem.length
      if (pendingLen > maxObservedBytes) {
        oversized = true
        chunks.length = 0
        pendingLen = 0
      } else {
        chunks.push(rem)
      }
    }
  }

  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk)
      if (sse) {
        observeSse(decoder.decode(chunk, { stream: true }))
      } else if (!oversized) {
        const text = decoder.decode(chunk, { stream: true })
        pendingLen += text.length
        if (pendingLen > maxObservedBytes) {
          oversized = true
          chunks.length = 0
          pendingLen = 0
        } else if (text.length) {
          chunks.push(text)
        }
      }
    },
    flush() {
      if (!sse && !oversized) {
        const end = decoder.decode()
        if (end.length) {
          pendingLen += end.length
          chunks.push(end)
        }
        if (pendingLen <= maxObservedBytes) {
          const data = chunks.length === 1 ? chunks[0] : chunks.join("")
          if (ok || (onLimit && (data.includes("usage_limit_reached") || data.includes(unicodeEscape)))) record(data)
        }
      }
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
