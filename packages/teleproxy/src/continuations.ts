import type { Readable } from "node:stream"

export const turnStateHeader = "x-codex-turn-state"
// Without x-reasoning-included, Codex counts earlier reasoning twice and compacts too early.
export const codexResponseHeaders = [turnStateHeader, "x-reasoning-included"]

const maxObservedBytes = 1024 * 1024
// Observed event names and limit codes use only [a-z._], which JSON can escape as \u002e, \u005f, or \u0061-\u007a.
const asciiEscapeNeedle = Buffer.from("\\u00")
const maxEscapeChecks = 8
const wsMetadataNeedle = Buffer.from("response.metadata")
const limitNeedle = Buffer.from("usage_limit_reached")
const responseCNeedle = Buffer.from("response.c")
const responseCreatedNeedle = Buffer.from("response.created")
const responseCompletedNeedle = Buffer.from("response.completed")
const emptyBuf = Buffer.alloc(0)
const turnEnds = new Set(["response.completed", "response.failed", "response.incomplete", "response.cancelled", "error"])
// Responses events start with their type, so the head of a frame over the cap still says whether it ends the turn.
const headBytes = 256
const headType = /^\s*\{\s*"type"\s*:\s*"([a-z._]+)"/
const noop = () => {}

export interface NodeStreamMeta {
  readonly stream: Readable
  readonly webBody: ReadableStream<Uint8Array>
  readonly onChunk: Array<(chunk: Buffer) => void>
  readonly onEnd: Array<() => void>
  readonly onClose: Array<() => void>
  claimed: boolean
  closed: boolean
  ended: boolean
  pendingError: unknown
  hasPendingError: boolean
  readonly detachPending: () => void
}

interface WebStreamHooks {
  readonly onClose: Array<() => void>
  closed: boolean
}

const nodeStreams = new WeakMap<Response, NodeStreamMeta>()
const webStreamHooks = new WeakMap<Response, WebStreamHooks>()

export function runNodeStreamClose(meta: NodeStreamMeta): void {
  if (meta.closed) return
  meta.closed = true
  for (let i = 0; i < meta.onClose.length; i++) meta.onClose[i]()
}

export function createNodeStreamResponse(stream: Readable, init: ResponseInit): Response {
  let attached = false
  let doneWeb = false
  let cleanupWeb: (() => void) | undefined

  const onEarlyError = (error: unknown) => {
    meta.hasPendingError = true
    meta.pendingError = error
    runNodeStreamClose(meta)
  }
  const onEarlyEnd = () => {
    meta.ended = true
  }
  const onEarlyClose = () => {
    runNodeStreamClose(meta)
  }

  let pendingDetached = false
  const detachPending = () => {
    if (pendingDetached) return
    pendingDetached = true
    stream.off("error", onEarlyError)
    stream.off("end", onEarlyEnd)
    stream.off("close", onEarlyClose)
  }

  let pausedByBackpressure = false
  const webBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!attached) {
        attached = true
        meta.claimed = true
        detachPending()
        if (meta.hasPendingError) {
          doneWeb = true
          runNodeStreamClose(meta)
          controller.error(meta.pendingError)
          return
        }
        if (meta.ended) {
          doneWeb = true
          for (let i = 0; i < meta.onEnd.length; i++) meta.onEnd[i]()
          runNodeStreamClose(meta)
          controller.close()
          return
        }
        if (meta.closed || stream.destroyed) {
          doneWeb = true
          runNodeStreamClose(meta)
          controller.error(new Error("Premature close"))
          return
        }
        const onData = (raw: Buffer | string) => {
          const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
          for (let i = 0; i < meta.onChunk.length; i++) meta.onChunk[i](chunk)
          if (doneWeb) return
          controller.enqueue(chunk)
          if ((controller.desiredSize ?? 0) <= 0) {
            pausedByBackpressure = true
            stream.pause()
          }
        }
        const onEnd = () => {
          if (doneWeb) return
          doneWeb = true
          cleanupWeb?.()
          for (let i = 0; i < meta.onEnd.length; i++) meta.onEnd[i]()
          runNodeStreamClose(meta)
          controller.close()
        }
        const onError = (error: unknown) => {
          if (doneWeb) return
          doneWeb = true
          cleanupWeb?.()
          runNodeStreamClose(meta)
          controller.error(error)
        }
        const onClose = () => {
          if (doneWeb) return
          doneWeb = true
          cleanupWeb?.()
          runNodeStreamClose(meta)
          controller.error(new Error("Premature close"))
        }
        cleanupWeb = () => {
          stream.off("data", onData)
          stream.off("end", onEnd)
          stream.off("error", onError)
          stream.off("close", onClose)
        }
        stream.once("end", onEnd)
        stream.once("error", onError)
        stream.once("close", onClose)
        stream.on("data", onData)
        if (!doneWeb && !pausedByBackpressure) stream.resume()
        return
      }
      if (!doneWeb) {
        pausedByBackpressure = false
        stream.resume()
      }
    },
    cancel() {
      doneWeb = true
      meta.claimed = true
      detachPending()
      cleanupWeb?.()
      runNodeStreamClose(meta)
      if (!stream.destroyed) {
        stream.on("error", noop)
        stream.destroy()
      }
    },
  }, { highWaterMark: 0 })

  const meta: NodeStreamMeta = {
    stream,
    webBody,
    onChunk: [],
    onEnd: [],
    onClose: [],
    claimed: false,
    closed: false,
    ended: false,
    pendingError: undefined,
    hasPendingError: false,
    detachPending,
  }
  stream.once("error", onEarlyError)
  stream.once("end", onEarlyEnd)
  stream.once("close", onEarlyClose)

  const response = new Response(webBody, init)
  nodeStreams.set(response, meta)
  return response
}

function getUnclaimedNodeStream(response: Response): NodeStreamMeta | undefined {
  const meta = nodeStreams.get(response)
  if (!meta || meta.claimed || response.bodyUsed || response.body !== meta.webBody) return undefined
  return meta
}

export function claimNodeStream(response: Response): NodeStreamMeta | undefined {
  const meta = getUnclaimedNodeStream(response)
  if (!meta) return undefined
  meta.claimed = true
  meta.detachPending()
  return meta
}

export function attachCloseHook(response: Response, onClose: () => void): boolean {
  const nodeMeta = getUnclaimedNodeStream(response)
  if (nodeMeta) {
    if (nodeMeta.closed || nodeMeta.hasPendingError || nodeMeta.stream.destroyed) {
      onClose()
    } else {
      nodeMeta.onClose.push(onClose)
    }
    return true
  }
  const webMeta = webStreamHooks.get(response)
  if (webMeta) {
    if (webMeta.closed) onClose()
    else webMeta.onClose.push(onClose)
    return true
  }
  return false
}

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
export function observeWebSocketTurnState(bind: (state: string) => void, onLimit?: OnLimit, onDone?: () => void) {
  const header = Buffer.alloc(10)
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let headerBytes = 0
  let remaining = 0
  let opcode = 0
  let final = false
  let observing = true
  let message: Buffer | undefined
  let size = 0
  let cap = maxObservedBytes

  function inspect(complete: Buffer) {
    const relevant = complete.includes(wsMetadataNeedle)
      || (onDone && (complete.includes("response.completed") || complete.includes("response.failed")
        || complete.includes("response.incomplete") || complete.includes("response.cancelled") || complete.includes('"error"')))
      || (onLimit && complete.includes(limitNeedle))
      || hasAsciiUnicodeEscape(complete)
    if (!relevant) return
    let event
    try {
      event = JSON.parse(decoder.decode(complete))
    } catch {
      return
    }
    observeLimit(event, onLimit)
    if (onDone && turnEnds.has(event?.type)) onDone()
    if (event?.type !== "response.metadata" || !event.headers || typeof event.headers !== "object") return
    const value = Object.entries(event.headers).find(([name]) => name.toLowerCase() === turnStateHeader)?.[1]
    const state = Array.isArray(value) ? value[0] : value
    if (typeof state === "string" && state.trim()) bind(state.trim())
  }

  function inspectHead(head: Buffer) {
    if (onDone && turnEnds.has(headType.exec(head.toString("latin1"))?.[1] ?? "")) onDone()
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
          else inspectHead(chunk.subarray(offset, offset + headBytes))
          offset += remaining
          remaining = 0
          continue
        }
        if (opcode === 1) {
          message = Buffer.alloc(0)
          size = 0
          cap = maxObservedBytes
        } else if (opcode === 2) message = undefined
        if (message && opcode <= 1 && length > cap - size) {
          cap = headBytes
          size = Math.min(size, headBytes)
          message = onDone && Buffer.from(message.subarray(0, size))
        }
      }

      const count = Math.min(remaining, chunk.length - offset)
      if (message && opcode <= 1) {
        const kept = Math.min(count, cap - size)
        if (size + kept > message.length) {
          const grown = Buffer.allocUnsafe(Math.min(cap, Math.max(message.length * 2, size + kept)))
          message.copy(grown, 0, 0, size)
          message = grown
        }
        chunk.copy(message, size, offset, offset + kept)
        size += kept
      }
      remaining -= count
      offset += count
      if (remaining === 0 && final && opcode <= 1 && message) {
        const complete = message.subarray(0, size)
        message = undefined
        if (cap === headBytes) inspectHead(complete)
        else inspect(complete)
      }
    }
  }
}

let boundaryStart = 0
let boundaryEnd = 0

function findBufferEventBoundary(buf: Buffer, from: number, len = buf.length): boolean {
  let i = buf.indexOf(0x0a, from)
  while (i !== -1 && i < len) {
    const next = i + 1
    if (next < len) {
      const code = buf[next]
      if (code === 0x0a) {
        boundaryStart = i > from && buf[i - 1] === 0x0d ? i - 1 : i
        boundaryEnd = next + 1
        return true
      }
      if (code === 0x0d && next + 1 < len && buf[next + 1] === 0x0a) {
        boundaryStart = i > from && buf[i - 1] === 0x0d ? i - 1 : i
        boundaryEnd = next + 2
        return true
      }
    }
    i = buf.indexOf(0x0a, next)
  }
  return false
}

function isTargetAsciiEscape(hi: number, lo: number): boolean {
  switch (hi) {
    case 0x36: { // 0x61..0x6f ('a'..'o')
      if (lo >= 0x31 && lo <= 0x39) return true
      const lower = lo | 0x20
      return lower >= 0x61 && lower <= 0x66
    }
    case 0x37: // 0x70..0x7a ('p'..'z')
      return (lo >= 0x30 && lo <= 0x39) || (lo | 0x20) === 0x61
    case 0x32: // 0x2e ('.')
      return (lo | 0x20) === 0x65
    case 0x35: // 0x5f ('_')
      return (lo | 0x20) === 0x66
    default:
      return false
  }
}

function scanAsciiUnicodeEscapes(buf: Buffer, from: number, first: number): boolean {
  const len = buf.length
  const scanLimit = len - 3
  let matches = 0
  for (let i = first; i < scanLimit; i++) {
    if (buf[i] !== 0x5c || buf[i + 1] !== 0x75 || buf[i + 2] !== 0x30 || buf[i + 3] !== 0x30) continue
    if (i + 5 >= len) {
      let slashes = 0
      for (let j = i - 1; j >= from && buf[j] === 0x5c; j--) slashes++
      return (slashes & 1) === 0
    }
    if (isTargetAsciiEscape(buf[i + 4], buf[i + 5])) {
      if (++matches > maxEscapeChecks) return true
      let slashes = 0
      for (let j = i - 1; j >= from && buf[j] === 0x5c; j--) slashes++
      if ((slashes & 1) === 0) return true
    }
    i += 3
  }
  return false
}

function hasAsciiUnicodeEscape(buf: Buffer, from = 0): boolean {
  const first = buf.indexOf(asciiEscapeNeedle, from)
  return first !== -1 && scanAsciiUnicodeEscapes(buf, from, first)
}

function findLastEventBreakEnd(buf: Buffer, from = 0): number {
  let i = buf.lastIndexOf(0x0a)
  while (i > from) {
    const prev = buf[i - 1]
    if (prev === 0x0a) {
      if (i - 2 >= from && (buf[i - 2] === 0x0a || (buf[i - 2] === 0x0d && i - 3 >= from && buf[i - 3] === 0x0a))) return -1
      return i + 1
    }
    if (i - 2 >= from && prev === 0x0d && buf[i - 2] === 0x0a) {
      if (i - 3 >= from && (buf[i - 3] === 0x0a || (buf[i - 3] === 0x0d && i - 4 >= from && buf[i - 4] === 0x0a))) return -1
      return i + 1
    }
    i = buf.lastIndexOf(0x0a, i - 1)
  }
  return from
}

function mayBeRelevantChunk(chunk: Buffer, from: number, ok: boolean, hasLimit: boolean): boolean {
  return (ok && chunk.includes(responseCNeedle, from))
    || (hasLimit && chunk.includes(limitNeedle, from))
    || ((ok || hasLimit) && hasAsciiUnicodeEscape(chunk, from))
}

function skipIrrelevantTail(chunk: Buffer, from: number, ok: boolean, hasLimit: boolean): number {
  if (from >= chunk.length) return from
  if (mayBeRelevantChunk(chunk, from, ok, hasLimit)) return -1
  return findLastEventBreakEnd(chunk, from)
}

function createResponseObserver(sse: boolean, ok: boolean, bind: (id: string) => void, onLimit?: OnLimit) {
  const hasLimit = onLimit !== undefined
  const pendingChunks: Buffer[] = []
  const tailBuf = Buffer.allocUnsafe(6)
  let pendingLen = 0
  let tailLen = 0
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

  let firstEvent = true
  function observeSseEvent(event: Buffer) {
    // Inspect the assembled frame so a UTF-8 BOM may span several chunks.
    if (firstEvent) {
      firstEvent = false
      if (event[0] === 0xef && event[1] === 0xbb && event[2] === 0xbf) event = event.subarray(3)
    }
    if (event.length === 0 || event.length > maxObservedBytes) return
    const relevant = (hasLimit && event.includes(limitNeedle))
      || (ok && event.includes(responseCNeedle) && (event.includes(responseCreatedNeedle) || event.includes(responseCompletedNeedle)))
      || ((ok || hasLimit) && hasAsciiUnicodeEscape(event))
    if (!relevant) return
    record(event.toString("utf8").split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n"))
  }

  function observeSseChunk(chunk: Buffer) {
    if (chunk.length === 0) return
    let cursor = 0
    let skipped = false
    if (!firstEvent && pendingLen === 0 && !oversized) {
      const next = skipIrrelevantTail(chunk, 0, ok, hasLimit)
      if (next >= 0) {
        if (next === chunk.length) return
        cursor = next
        skipped = true
      }
    }
    if (!skipped && tailLen > 0) {
      const prevTailLen = tailLen
      const headLen = Math.min(chunk.length, 3)
      chunk.copy(tailBuf, prevTailLen, 0, headLen)
      if (findBufferEventBoundary(tailBuf, 0, prevTailLen + headLen)) {
        const start = boundaryStart
        const end = boundaryEnd
        if (!oversized) {
          const trim = prevTailLen - start
          if (trim >= 0) {
            const eventLen = pendingLen - trim
            if (eventLen <= maxObservedBytes) {
              const raw = pendingChunks.length === 1
                ? (trim > 0 ? pendingChunks[0].subarray(0, eventLen) : pendingChunks[0])
                : (trim > 0 ? Buffer.concat(pendingChunks, pendingLen).subarray(0, eventLen) : Buffer.concat(pendingChunks, pendingLen))
              observeSseEvent(raw)
            }
          } else {
            const extraLen = -trim
            if (pendingLen + extraLen <= maxObservedBytes) {
              pendingChunks.push(chunk.subarray(0, extraLen))
              observeSseEvent(Buffer.concat(pendingChunks, pendingLen + extraLen))
            }
          }
        }
        firstEvent = false
        pendingChunks.length = 0
        pendingLen = 0
        oversized = false
        tailLen = 0
        cursor = end - prevTailLen
        const next = skipIrrelevantTail(chunk, cursor, ok, hasLimit)
        if (next >= 0) {
          if (next === chunk.length) return
          cursor = next
          skipped = true
        }
      }
    }

    if (!skipped) {
      for (;;) {
        if (!findBufferEventBoundary(chunk, cursor)) break
        const start = boundaryStart
        const end = boundaryEnd
        if (pendingLen > 0 || oversized) {
          if (!oversized && pendingLen + (start - cursor) <= maxObservedBytes) {
            const added = start - cursor
            if (added > 0) pendingChunks.push(chunk.subarray(cursor, start))
            observeSseEvent(pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingLen + added))
          }
          firstEvent = false
          pendingChunks.length = 0
          pendingLen = 0
          oversized = false
          tailLen = 0
          cursor = end
          const next = skipIrrelevantTail(chunk, cursor, ok, hasLimit)
          if (next >= 0) {
            if (next === chunk.length) return
            cursor = next
            break
          }
          continue
        }
        const wasFirst = firstEvent
        observeSseEvent(chunk.subarray(cursor, start))
        cursor = end
        if (wasFirst) {
          const next = skipIrrelevantTail(chunk, cursor, ok, hasLimit)
          if (next >= 0) {
            if (next === chunk.length) return
            cursor = next
            break
          }
        }
      }
    }

    const remLen = chunk.length - cursor
    if (remLen <= 0) return
    const rem = cursor === 0 ? chunk : chunk.subarray(cursor)
    if (remLen >= 3) {
      rem.copy(tailBuf, 0, remLen - 3, remLen)
      tailLen = 3
    } else {
      const total = tailLen + remLen
      if (total > 3) {
        const keep = 3 - remLen
        tailBuf.copy(tailBuf, 0, tailLen - keep, tailLen)
        rem.copy(tailBuf, keep)
        tailLen = 3
      } else {
        rem.copy(tailBuf, tailLen)
        tailLen = total
      }
    }
    if (!oversized) {
      pendingLen += remLen
      if (pendingLen > maxObservedBytes) {
        oversized = true
        pendingChunks.length = 0
        pendingLen = 0
      } else {
        pendingChunks.push(rem)
      }
    }
  }

  function observeJsonChunk(chunk: Buffer) {
    if (oversized || chunk.length === 0) return
    pendingLen += chunk.length
    if (pendingLen > maxObservedBytes) {
      oversized = true
      pendingChunks.length = 0
      pendingLen = 0
    } else {
      pendingChunks.push(chunk)
    }
  }

  function flushJson() {
    if (oversized || pendingLen > maxObservedBytes) return
    const raw = pendingChunks.length === 1
      ? pendingChunks[0]
      : pendingChunks.length === 0 ? emptyBuf : Buffer.concat(pendingChunks, pendingLen)
    if (ok || (hasLimit && (raw.includes(limitNeedle) || hasAsciiUnicodeEscape(raw)))) {
      record(raw.toString("utf8"))
    }
  }

  return {
    onChunk: sse ? observeSseChunk : observeJsonChunk,
    onEnd: sse ? undefined : flushJson,
  }
}

export function trackResponseIds(response: Response, bind: (id: string) => void, onLimit?: OnLimit): Response {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) return response
  const sse = type === "text/event-stream"
  const { onChunk, onEnd } = createResponseObserver(sse, response.ok, bind, onLimit)

  const nodeMeta = getUnclaimedNodeStream(response)
  if (nodeMeta) {
    nodeMeta.onChunk.push(onChunk)
    if (onEnd) nodeMeta.onEnd.push(onEnd)
    return response
  }

  const reader = response.body.getReader()
  const webHooks: WebStreamHooks = { onClose: [], closed: false }
  const runWebClose = () => {
    if (webHooks.closed) return
    webHooks.closed = true
    for (let i = 0; i < webHooks.onClose.length; i++) webHooks.onClose[i]()
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          onEnd?.()
          runWebClose()
          controller.close()
          return
        }
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        onChunk(chunk)
        controller.enqueue(value)
      } catch (error) {
        runWebClose()
        controller.error(error)
      }
    },
    async cancel(reason) {
      runWebClose()
      await reader.cancel(reason).catch(() => {})
    },
  })
  const tracked = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  webStreamHooks.set(tracked, webHooks)
  return tracked
}

export async function discardLimitResponse(response: Response, onLimit: OnLimit, stop?: AbortSignal) {
  const type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase()
  if (!response.body || (type !== "text/event-stream" && type !== "application/json")) {
    return response.body?.cancel()
  }
  const tracked = trackResponseIds(response, () => {}, onLimit)
  const nodeMeta = claimNodeStream(tracked)
  if (nodeMeta) {
    const { stream, onChunk, onEnd } = nodeMeta
    if (nodeMeta.hasPendingError || nodeMeta.closed || stream.destroyed) {
      runNodeStreamClose(nodeMeta)
      return
    }
    if (nodeMeta.ended) {
      for (let i = 0; i < onEnd.length; i++) onEnd[i]()
      runNodeStreamClose(nodeMeta)
      return
    }
    await new Promise<void>(resolve => {
      let bytes = 0
      let finished = false
      const done = (ended: boolean) => {
        if (finished) return
        finished = true
        stream.off("data", onData)
        stream.off("end", handleEnd)
        stream.off("error", handleClose)
        stream.off("close", handleClose)
        stop?.removeEventListener("abort", drop)
        if (ended) {
          for (let i = 0; i < onEnd.length; i++) onEnd[i]()
        }
        runNodeStreamClose(nodeMeta)
        resolve()
      }
      const onData = (raw: Buffer | string) => {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        bytes += chunk.byteLength
        if (bytes > maxObservedBytes) return drop()
        for (let i = 0; i < onChunk.length; i++) onChunk[i](chunk)
      }
      const drop = () => {
        done(false)
        stream.on("error", noop)
        stream.destroy()
      }
      const handleEnd = () => done(true)
      const handleClose = () => done(false)
      stream.once("end", handleEnd)
      stream.once("error", handleClose)
      stream.once("close", handleClose)
      stop?.addEventListener("abort", drop, { once: true })
      stream.on("data", onData)
      stream.resume()
    })
    return
  }
  let bytes = 0
  await tracked.body!.pipeTo(new WritableStream<Uint8Array>({
    write(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > maxObservedBytes) controller.error()
    },
  }), { signal: stop }).catch(() => {})
}
