import { existsSync, readFileSync } from "node:fs"
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { join } from "node:path"
import { pipeline } from "node:stream"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"
import { pollClaude } from "./claude-usage.ts"
import { replaceFile } from "./claude-launch.mjs"
import { chatRequest, chatReply } from "./chat.ts"
import { applySubscriptionEnds } from "./subscriptions.ts"
import { accountExpiresAt, fresh, readAccounts, rejected, subscriptionEnded, type Account } from "./accounts.ts"
import { attachCloseHook, createNodeStreamResponse, discardLimitResponse, pinnedRejection, trackResponseIds, turnStateHeader } from "./continuations.ts"
import { affinityKey, affinityTtl, backAt, parseLimits, remaining, Router, type Caller, type Window } from "./routing.ts"

function canRoute(account: Account, now: number) {
  return !account.needsLogin && !subscriptionEnded(account, now)
}

const codexApi = "https://chatgpt.com/backend-api/codex"
const quotaBase = "https://chatgpt.com/backend-api/wham/"
const hour = 3600_000
const quotaInterval = 15 * 60_000
const refreshLead = 5 * 60_000
const pollConcurrency = 4
const keyModel = Buffer.from("model")
const keyPromptCache = Buffer.from("prompt_cache_key")
const keyPrevResponse = Buffer.from("previous_response_id")
type Tick = { at: number, renewal: number | null }
type ModelBody = { model?: string, prompt_cache_key?: string, previous_response_id?: string }
export type RequestBody = Buffer | ReadableStream<Uint8Array> | undefined
export type ParsedBody = { value: unknown, valid: boolean }

// A reply can hold its socket for minutes, so a socket cap would queue new requests while their timeout runs.
// `timeout` closes idle sockets before the upstream does. Node never applies it to a socket with a request on it.
const keepAliveHttpAgent = new HttpAgent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: Infinity,
  maxFreeSockets: 16,
  timeout: 60_000,
  scheduling: "lifo",
})
const keepAliveHttpsAgent = new HttpsAgent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: Infinity,
  maxFreeSockets: 16,
  timeout: 60_000,
  maxCachedSessions: 100,
  scheduling: "lifo",
})

function appendHeader(target: Record<string, string | string[]>, key: string, value: string) {
  const name = key.toLowerCase()
  if (name === "host") return
  const existing = target[name]
  if (existing === undefined) target[name] = value
  else if (Array.isArray(existing)) existing.push(value)
  else target[name] = [existing, value]
}

export const keepAliveFetch: typeof fetch = async (input, init) => {
  const fromRequest = input instanceof Request ? input : undefined
  const url = input instanceof Request ? new URL(input.url) : input instanceof URL ? input : new URL(input)
  const method = (init?.method ?? fromRequest?.method ?? "GET").toUpperCase()
  const redirect = init?.redirect ?? fromRequest?.redirect ?? "follow"
  const signal = init?.signal ?? fromRequest?.signal ?? undefined
  if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError")

  const reqHeaders: Record<string, string | string[]> = {}
  const rawHeaders = init?.headers ?? fromRequest?.headers
  if (rawHeaders instanceof Headers) {
    for (const [key, value] of rawHeaders) appendHeader(reqHeaders, key, value)
  } else if (Array.isArray(rawHeaders)) {
    for (const [key, value] of rawHeaders) appendHeader(reqHeaders, key, value)
  } else if (rawHeaders) {
    for (const key in rawHeaders) appendHeader(reqHeaders, key, rawHeaders[key])
  }

  reqHeaders["accept-encoding"] ??= "identity"
  const rawBody = init?.body !== undefined ? init.body : fromRequest?.body
  let bodyBuf: Buffer | undefined
  let bodyStream: ReadableStream<Uint8Array> | undefined
  if (rawBody != null) {
    if (typeof rawBody === "string") bodyBuf = Buffer.from(rawBody, "utf8")
    else if (Buffer.isBuffer(rawBody)) bodyBuf = rawBody
    else if (ArrayBuffer.isView(rawBody)) bodyBuf = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
    else if (rawBody instanceof ArrayBuffer) bodyBuf = Buffer.from(rawBody)
    else if (rawBody instanceof URLSearchParams) {
      bodyBuf = Buffer.from(rawBody.toString(), "utf8")
      if (!("content-type" in reqHeaders)) reqHeaders["content-type"] = "application/x-www-form-urlencoded;charset=UTF-8"
    } else if (typeof (rawBody as ReadableStream<Uint8Array>).getReader === "function") {
      bodyStream = rawBody as ReadableStream<Uint8Array>
    } else {
      bodyBuf = Buffer.from(await new Response(rawBody).arrayBuffer())
    }
  }
  if (bodyBuf !== undefined && !("content-length" in reqHeaders)) {
    reqHeaders["content-length"] = String(bodyBuf.byteLength)
  }

  const isHttps = url.protocol === "https:"
  const requestFn = isHttps ? httpsRequest : httpRequest
  const agent = isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let incoming: IncomingMessage | undefined
    const nodeReq = requestFn(url, { method, headers: reqHeaders, agent })

    const cleanupAbort = () => {
      signal?.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError")
      // A request without a socket yet does not emit its error until the agent assigns one.
      if (!settled) {
        settled = true
        reject(reason)
      }
      nodeReq.destroy(reason)
      if (incoming && !incoming.complete) incoming.destroy()
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true })

    nodeReq.on("error", error => {
      cleanupAbort()
      if (!settled) {
        settled = true
        reject(error)
      }
    })

    nodeReq.on("response", res => {
      incoming = res
      res.once("end", cleanupAbort)
      res.once("close", cleanupAbort)
      const status = res.statusCode ?? 502
      if (status >= 300 && status < 400 && redirect === "error") {
        cleanupAbort()
        res.destroy()
        if (!settled) {
          settled = true
          reject(new TypeError("redirect refused"))
        }
        return
      }
      const resHeaders = new Headers()
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        resHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1])
      }
      if (settled) return
      settled = true
      if (status === 101 || status === 204 || status === 205 || status === 304 || method === "HEAD") {
        res.resume()
        resolve(new Response(null, { status, statusText: res.statusMessage, headers: resHeaders }))
        return
      }
      const encoding = resHeaders.get("content-encoding")?.toLowerCase()
      const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
        : encoding === "deflate" ? createInflate()
        : encoding === "br" ? createBrotliDecompress() : undefined
      if (decoder) {
        resHeaders.delete("content-encoding")
        resHeaders.delete("content-length")
        // Pipeline propagates errors and downstream cancellation in both directions.
        pipeline(res, decoder, () => {})
      }
      resolve(createNodeStreamResponse(decoder ?? res, { status, statusText: res.statusMessage, headers: resHeaders }))
    })

    if (bodyBuf !== undefined) {
      nodeReq.end(bodyBuf)
    } else if (bodyStream !== undefined) {
      const reader = bodyStream.getReader()
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) {
              nodeReq.end()
              return
            }
            if (nodeReq.destroyed) {
              await reader.cancel().catch(() => {})
              return
            }
            if (!nodeReq.write(value)) {
              await new Promise<void>(resolveDrain => {
                const onDone = () => {
                  nodeReq.off("drain", onDone)
                  nodeReq.off("close", onDone)
                  nodeReq.off("error", onDone)
                  resolveDrain()
                }
                nodeReq.once("drain", onDone)
                nodeReq.once("close", onDone)
                nodeReq.once("error", onDone)
              })
            }
          }
        } catch (error) {
          nodeReq.destroy(error instanceof Error ? error : new Error(String(error)))
        }
      })()
    } else {
      nodeReq.end()
    }
  })
}

function bodyView(body: Buffer | undefined) {
  return body && new Uint8Array(body.buffer as ArrayBuffer, body.byteOffset, body.byteLength)
}

function skipWs(buf: Buffer, i: number, len: number): number {
  while (i < len) {
    const b = buf[i]
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) break
    i++
  }
  return i
}

const emptyU32 = new Uint32Array(0)
const validEscape = new Uint8Array(256)
for (const ch of '"\\/bfnrt') validEscape[ch.charCodeAt(0)] = 1
const validHex = new Uint8Array(256)
for (let c = 0x30; c <= 0x39; c++) validHex[c] = 1
for (let c = 0x41; c <= 0x46; c++) validHex[c] = 1
for (let c = 0x61; c <= 0x66; c++) validHex[c] = 1

function skipString(buf: Buffer, pos: number, len: number, u32: Uint32Array, align: number, wordCount: number): number {
  let i = pos + 1
  while (i < len) {
    // Drain 0..3 prefix bytes until (i - align) is 4-byte aligned.
    while (i < len && ((i - align) & 3) !== 0) {
      const ch = buf[i]
      if (ch === 0x22) return i + 1
      if (ch < 0x20) return -1
      if (ch === 0x5c) {
        if (++i >= len) return -1
        const escape = buf[i]
        if (escape === 0x75) {
          if (i + 4 >= len) return -1
          if (!(validHex[buf[i + 1]] & validHex[buf[i + 2]] & validHex[buf[i + 3]] & validHex[buf[i + 4]])) return -1
          i += 4
        } else if (!validEscape[escape]) {
          return -1
        }
      }
      i++
    }
    if (i >= len) return -1
    let w = (i - align) >>> 2
    // Check one word first so short keys finish without reading 3 extra words.
    if (w < wordCount) {
      const word = u32[w]
      const q = word ^ 0x22222222
      const s = word ^ 0x5c5c5c5c
      if (!((((word - 0x20202020) & ~word) | ((q - 0x01010101) & ~q) | ((s - 0x01010101) & ~s)) & 0x80808080)) {
        w++
        // 4x unrolled SWAR word loop (16 bytes per iteration).
        while (w + 4 <= wordCount) {
          const w0 = u32[w]
          const w1 = u32[w + 1]
          const w2 = u32[w + 2]
          const w3 = u32[w + 3]
          const q0 = w0 ^ 0x22222222, s0 = w0 ^ 0x5c5c5c5c
          const q1 = w1 ^ 0x22222222, s1 = w1 ^ 0x5c5c5c5c
          const q2 = w2 ^ 0x22222222, s2 = w2 ^ 0x5c5c5c5c
          const q3 = w3 ^ 0x22222222, s3 = w3 ^ 0x5c5c5c5c
          if (
            (
              ((w0 - 0x20202020) & ~w0) | ((q0 - 0x01010101) & ~q0) | ((s0 - 0x01010101) & ~s0)
              | ((w1 - 0x20202020) & ~w1) | ((q1 - 0x01010101) & ~q1) | ((s1 - 0x01010101) & ~s1)
              | ((w2 - 0x20202020) & ~w2) | ((q2 - 0x01010101) & ~q2) | ((s2 - 0x01010101) & ~s2)
              | ((w3 - 0x20202020) & ~w3) | ((q3 - 0x01010101) & ~q3) | ((s3 - 0x01010101) & ~s3)
            ) & 0x80808080
          ) break
          w += 4
        }
        while (w < wordCount) {
          const nw = u32[w]
          const nq = nw ^ 0x22222222
          const ns = nw ^ 0x5c5c5c5c
          if ((((nw - 0x20202020) & ~nw) | ((nq - 0x01010101) & ~nq) | ((ns - 0x01010101) & ~ns)) & 0x80808080) break
          w++
        }
      }
    }
    i = align + (w << 2)
    // Single-pass drain for the flagged word or final 0..3 trailing bytes.
    const stop = w < wordCount ? i + 4 : len
    while (i < stop) {
      const ch = buf[i]
      if (ch === 0x22) return i + 1
      if (ch < 0x20) return -1
      if (ch === 0x5c) {
        if (++i >= len) return -1
        const escape = buf[i]
        if (escape === 0x75) {
          if (i + 4 >= len) return -1
          if (!(validHex[buf[i + 1]] & validHex[buf[i + 2]] & validHex[buf[i + 3]] & validHex[buf[i + 4]])) return -1
          i += 4
        } else if (!validEscape[escape]) {
          return -1
        }
        i++
        break
      }
      i++
    }
  }
  return -1
}

function skipNumber(buf: Buffer, pos: number, len: number): number {
  let i = pos
  if (buf[i] === 0x2d) i++
  if (i >= len) return -1
  if (buf[i] === 0x30) {
    i++
  } else if (buf[i] >= 0x31 && buf[i] <= 0x39) {
    i++
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) i++
  } else {
    return -1
  }
  if (i < len && buf[i] === 0x2e) {
    i++
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) return -1
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) i++
  }
  if (i < len && (buf[i] === 0x65 || buf[i] === 0x45)) {
    i++
    if (i < len && (buf[i] === 0x2b || buf[i] === 0x2d)) i++
    if (i >= len || buf[i] < 0x30 || buf[i] > 0x39) return -1
    while (i < len && buf[i] >= 0x30 && buf[i] <= 0x39) i++
  }
  return i
}

function skipValue(buf: Buffer, pos: number, len: number, u32: Uint32Array, align: number, wordCount: number, depth = 0): number {
  if (pos >= len) return -1
  const b = buf[pos]
  if (b === 0x22) return skipString(buf, pos, len, u32, align, wordCount)
  if (b === 0x7b || b === 0x5b) {
    // Bound recursion and let JSON.parse handle unusually deep payloads.
    if (depth >= 128) return -1
    const object = b === 0x7b
    const close = object ? 0x7d : 0x5d
    let i = skipWs(buf, pos + 1, len)
    if (buf[i] === close) return i + 1
    for (;;) {
      if (object) {
        if (buf[i] !== 0x22) return -1
        i = skipString(buf, i, len, u32, align, wordCount)
        if (i < 0) return -1
        i = skipWs(buf, i, len)
        if (buf[i] !== 0x3a) return -1
        i = skipWs(buf, i + 1, len)
      }
      i = skipValue(buf, i, len, u32, align, wordCount, depth + 1)
      if (i < 0) return -1
      i = skipWs(buf, i, len)
      if (buf[i] === close) return i + 1
      if (buf[i] !== 0x2c) return -1
      i = skipWs(buf, i + 1, len)
    }
  }
  if (b === 0x74) return pos + 4 <= len && buf[pos + 1] === 0x72 && buf[pos + 2] === 0x75 && buf[pos + 3] === 0x65 ? pos + 4 : -1
  if (b === 0x66) return pos + 5 <= len && buf[pos + 1] === 0x61 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x73 && buf[pos + 4] === 0x65 ? pos + 5 : -1
  if (b === 0x6e) return pos + 4 <= len && buf[pos + 1] === 0x75 && buf[pos + 2] === 0x6c && buf[pos + 3] === 0x6c ? pos + 4 : -1
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) return skipNumber(buf, pos, len)
  return -1
}

function matchTopLevelKey(buf: Buffer, keyStart: number, keyEnd: number): number {
  const rawStart = keyStart + 1
  const rawEnd = keyEnd - 1
  const rawLen = rawEnd - rawStart
  if (rawLen < 5 || rawLen > 120) return 0
  let escaped = false
  for (let k = rawStart; k < rawEnd; k++) {
    const b = buf[k]
    if (b < 0x20) return -1
    if (b === 0x5c) {
      escaped = true
      break
    }
  }
  if (escaped) {
    let decoded: unknown
    try {
      decoded = JSON.parse(buf.toString("utf8", keyStart, keyEnd))
    } catch {
      return -1
    }
    if (decoded === "model") return 1
    if (decoded === "prompt_cache_key") return 2
    if (decoded === "previous_response_id") return 3
    return 0
  }
  if (rawLen === 5 && buf.compare(keyModel, 0, 5, rawStart, rawEnd) === 0) return 1
  if (rawLen === 16 && buf.compare(keyPromptCache, 0, 16, rawStart, rawEnd) === 0) return 2
  if (rawLen === 20 && buf.compare(keyPrevResponse, 0, 20, rawStart, rawEnd) === 0) return 3
  return 0
}

function scanResponsesBody(buf: Buffer): ModelBody | undefined {
  const len = buf.length
  let i = skipWs(buf, 0, len)
  if (i >= len || buf[i] !== 0x7b) return undefined
  i = skipWs(buf, i + 1, len)
  if (i >= len || buf[i] === 0x7d) return undefined

  const align = (4 - (buf.byteOffset & 3)) & 3
  const wordCount = len > align ? (len - align) >>> 2 : 0
  const u32 = wordCount > 0 ? new Uint32Array(buf.buffer, buf.byteOffset + align, wordCount) : emptyU32

  let model: string | undefined
  let promptCacheKey: string | undefined
  let previousResponseId: string | undefined
  let prevInvalid = false

  for (;;) {
    if (i >= len || buf[i] !== 0x22) return undefined
    const keyStart = i
    const keyEnd = skipString(buf, i, len, u32, align, wordCount)
    if (keyEnd < 0) return undefined
    const field = matchTopLevelKey(buf, keyStart, keyEnd)
    if (field < 0) return undefined
    i = skipWs(buf, keyEnd, len)
    if (i >= len || buf[i] !== 0x3a) return undefined
    i = skipWs(buf, i + 1, len)
    if (i >= len) return undefined
    const valStart = i
    const valEnd = skipValue(buf, valStart, len, u32, align, wordCount)
    if (valEnd < 0) return undefined
    if (field === 1) {
      if (buf[valStart] === 0x22) {
        try { model = JSON.parse(buf.toString("utf8", valStart, valEnd)) } catch { return undefined }
      } else {
        model = undefined
      }
    } else if (field === 2) {
      if (buf[valStart] === 0x22) {
        try { promptCacheKey = JSON.parse(buf.toString("utf8", valStart, valEnd)) } catch { return undefined }
      } else {
        promptCacheKey = undefined
      }
    } else if (field === 3) {
      if (buf[valStart] === 0x22) {
        try { previousResponseId = JSON.parse(buf.toString("utf8", valStart, valEnd)); prevInvalid = false } catch { return undefined }
      } else if (buf[valStart] === 0x6e && valEnd - valStart === 4) {
        previousResponseId = undefined
        prevInvalid = false
      } else {
        previousResponseId = undefined
        prevInvalid = true
      }
    }
    i = skipWs(buf, valEnd, len)
    if (i >= len) return undefined
    const sep = buf[i]
    if (sep === 0x2c) {
      i = skipWs(buf, i + 1, len)
      continue
    }
    if (sep === 0x7d) {
      i = skipWs(buf, i + 1, len)
      if (i !== len) return undefined
      break
    }
    return undefined
  }
  if (model === undefined || prevInvalid) return undefined
  return { model, prompt_cache_key: promptCacheKey, previous_response_id: previousResponseId }
}

export function parseRequestBody(body: Buffer | undefined, chat: boolean, pullfrogModel?: string, preParsed?: ParsedBody) {
  if (!body) return { payload: {} as ModelBody, streaming: false, includeUsage: false }
  let data
  if (preParsed) {
    if (!preParsed.valid) {
      return Response.json({ error: { message: "Invalid JSON: the request body is not valid JSON. Send one JSON object." } }, { status: 400 })
    }
    data = preParsed.value as Record<string, unknown>
  } else {
    if (!chat) {
      const scanned = scanResponsesBody(body)
      if (scanned) return { payload: scanned, streaming: false, includeUsage: false }
    }
    try {
      data = JSON.parse(body.toString("utf8"))
    } catch {
      return Response.json({ error: { message: "Invalid JSON: the request body is not valid JSON. Send one JSON object." } }, { status: 400 })
    }
  }
  if (!data || typeof data !== "object" || typeof data.model !== "string")
    return Response.json({ error: { message: 'A model is required: the request body must be a JSON object with a "model" field that is a string.' } }, { status: 400 })
  if (data.previous_response_id != null && typeof data.previous_response_id !== "string")
    return Response.json({ error: { message: `Invalid previous response ID: "previous_response_id" must be a string or null, not ${typeof data.previous_response_id}.` } }, { status: 400 })
  let streaming = false, includeUsage = false, rewritten: Buffer | undefined
  if (chat) {
    streaming = data.stream === true
    includeUsage = data.stream_options?.include_usage === true
    data = chatRequest(data, pullfrogModel)
    if (typeof data === "string") return Response.json({ error: { message: `Unsupported chat request: ${data}. Chat Completions accepts only text messages, function tools and tool results.` } }, { status: 400 })
    rewritten = Buffer.from(JSON.stringify(data))
  }
  const payload: ModelBody = {
    model: data.model,
    prompt_cache_key: typeof data.prompt_cache_key === "string" ? data.prompt_cache_key : undefined,
    previous_response_id: typeof data.previous_response_id === "string" ? data.previous_response_id : undefined,
  }
  return { payload, streaming, includeUsage, body: rewritten }
}

function isEventStream(headers: Headers) {
  return headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "text/event-stream"
}

function holdBusy(response: Response, release: () => void, signal: AbortSignal): Response {
  if (!response.ok || !response.body || !isEventStream(response.headers)) {
    release()
    return response
  }
  if (signal.aborted) {
    release()
    return response
  }
  signal.addEventListener("abort", release, { once: true })
  if (attachCloseHook(response, release)) return response
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          release()
          controller.close()
        } else {
          controller.enqueue(value)
        }
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    async cancel(reason) {
      release()
      await reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function codexSession(headers: Headers) {
  return headers.get("thread-id") || headers.get("session-id") || headers.get("session_id")
}

export const anthropicDisabled = "Anthropic API access is disabled. This endpoint serves Codex only. For Claude, run `everyplace teleproxy claude` to use your Claude accounts, or set TELEPROXY_ANTHROPIC_API_KEY on the Teleproxy service to allow API-key access."

// Without `pinned`, every subscription is out of quota and `until` is when the first one is back.
// With it, only the subscription the conversation is pinned to is, and `others` says whether a new conversation would get another now.
// Clients such as T3 Code hold every new Codex session until `resets_at`, so it is left out while another subscription can answer.
export function usageError(until: number, pinned?: { others: boolean }) {
  const back = backAt(until, Date.now())
  const message = !pinned ? `Every Codex subscription is out of quota. The first one is back ${back}.`
    : `This conversation is pinned to a Codex subscription that is out of quota. It is back ${back}. `
      + (pinned.others ? "A new conversation can use another subscription." : "No other Codex subscription has quota right now either.")
  return { error: { type: "usage_limit_reached", message, ...(!pinned?.others && { resets_at: Math.floor(until / 1000) }) } }
}

export function usageResponse(until: number, body = usageError(until)) {
  return Response.json(body, { status: 429, headers: { "retry-after": String(retryAfter(until)) } })
}

export function retryAfter(until: number) {
  return Math.max(1, Math.ceil((until - Date.now()) / 1000))
}

function auth(account: Account, input?: Headers) {
  const headers = new Headers(input)
  headers.set("authorization", "Bearer " + account.credentials.access_token)
  headers.set("chatgpt-account-id", account.credentials.account_id)
  return headers
}

export function retryAt(header: string | null, now: number) {
  const time = header && /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header || "")
  return time > now ? time : now + 60_000
}

function shareRead<K>(inFlight: Map<K, Promise<unknown>>, key: K, read: () => Promise<unknown>) {
  const existing = inFlight.get(key)
  if (existing) return existing
  const pending = read().finally(() => {
    if (inFlight.get(key) === pending) inFlight.delete(key)
  })
  inFlight.set(key, pending)
  return pending
}

export class Pool {
  readonly accounts: Account[]
  readonly router: Router
  readonly dir: string
  readonly env: NodeJS.ProcessEnv
  readonly http: typeof fetch
  readonly #anthropicKey?: string
  readonly #owners = new Map<string, { account: Account, at: number }>()
  readonly #wsOwners = new Map<string, { account: Account, at: number }>()
  readonly #claudeChecks = new Map<string, number>()
  readonly #creditRetryAt = new WeakMap<Account, number>()
  readonly #quotaInFlight = new Map<Account, Promise<unknown>>()
  // Keyed by the credentials object, which a new sign-in or renewal replaces, so a read never answers for an older session.
  readonly #creditsInFlight = new Map<Account["credentials"], Promise<unknown>>()
  readonly warmHours?: Set<number>
  readonly history: Record<string, Tick>
  readonly stateFile: string
  constructor(dir: string, env: NodeJS.ProcessEnv, http: typeof fetch = keepAliveFetch) {
    this.dir = dir
    // A proxy must not reuse a Claude Code subscription or silently enable API billing.
    this.#anthropicKey = env.TELEPROXY_ANTHROPIC_API_KEY
    if (this.#anthropicKey && (!this.#anthropicKey.startsWith("sk-ant-api") || this.#anthropicKey === env.TELEPROXY_CLIENT_TOKEN))
      throw new Error("Set a dedicated Anthropic Console API key")
    this.env = {
      TELEPROXY_CLAUDE_USAGE: env.TELEPROXY_CLAUDE_USAGE,
      TELEPROXY_CLAUDE_WARM_MODEL: env.TELEPROXY_CLAUDE_WARM_MODEL,
      TELEPROXY_CODEX_CATALOG_VERSION: env.TELEPROXY_CODEX_CATALOG_VERSION,
      TELEPROXY_CODEX_CLIENT_ID: env.TELEPROXY_CODEX_CLIENT_ID,
      TELEPROXY_CODEX_WARM_MODEL: env.TELEPROXY_CODEX_WARM_MODEL,
      TELEPROXY_ALLOW_RESETS: env.TELEPROXY_ALLOW_RESETS, TELEPROXY_POOL_READ_ONLY: env.TELEPROXY_POOL_READ_ONLY,
      TELEPROXY_PULLFROG_MODEL: env.TELEPROXY_PULLFROG_MODEL,
      TELEPROXY_INTERACTIVE_RESERVE: env.TELEPROXY_INTERACTIVE_RESERVE, TELEPROXY_SESSION_COST: env.TELEPROXY_SESSION_COST,
    }
    this.router = new Router(this.env)
    this.http = http
    if (env.TELEPROXY_WARM_HOURS_UTC) {
      const hours = env.TELEPROXY_WARM_HOURS_UTC.split(",")
      if (!hours.every(h => /^(?:[01]?\d|2[0-3])$/.test(h))) throw new Error("Specify UTC hours from 0 to 23")
      this.warmHours = new Set(hours.map(Number))
    }
    this.accounts = readAccounts(dir)
    this.stateFile = join(dir, ".weekly.json")
    this.history = existsSync(this.stateFile) ? JSON.parse(readFileSync(this.stateFile, "utf8")) : {}
  }

  get anthropicEnabled() {
    return !!this.#anthropicKey
  }

  async quota(account: Account, operation = "usage", requestId?: string) {
    const read = () => this.#fetchQuota(account, operation, requestId)
    if (operation === "usage") return shareRead(this.#quotaInFlight, account, read)
    return read()
  }

  async #fetchQuota(account: Account, operation: string, requestId?: string) {
    const credits = operation === "rate-limit-reset-credits"
    const reset = operation === "rate-limit-reset-credits/consume"
    if (reset && (!requestId || !this.resetsEnabled)) throw new Error("Reset disabled")
    const now = Date.now()
    if (subscriptionEnded(account, now)) throw new Error("Codex subscription has ended")
    if (operation === "usage" && (account.checkAfter ?? 0) > now) throw new Error("Quota check cooling down")
    if (credits && (this.#creditRetryAt.get(account) ?? 0) > now) throw new Error("Credit check cooling down")
    const limit = account.usageBlockedUntil
    await fresh(account, this.env, this.http)
    const send = () => this.#requestQuota(account, operation, requestId, now, limit)
    return credits ? shareRead(this.#creditsInFlight, account.credentials, send) : send()
  }

  async #requestQuota(account: Account, operation: string, requestId: string | undefined, now: number, limit: number | undefined) {
    const credits = operation === "rate-limit-reset-credits"
    const reset = operation === "rate-limit-reset-credits/consume"
    const send = async () => {
      const credentials = account.credentials
      const headers = auth(account)
      headers.set("content-type", "application/json")
      const response = await this.http(quotaBase + operation, {
        method: reset ? "POST" : "GET", headers, redirect: "error", signal: AbortSignal.timeout(10000),
        body: reset ? JSON.stringify({ redeem_request_id: requestId }) : undefined,
      })
      return { response, renew: response.status === 401 && !credits && rejected(account, credentials, this.env) }
    }
    let { response, renew } = await send()
    if (renew) {
      await response.body?.cancel()
      await fresh(account, this.env, this.http)
      ;({ response } = await send())
    }
    if (response.status === 429) {
      const retry = retryAt(response.headers.get("retry-after"), now)
      if (credits) this.#creditRetryAt.set(account, retry)
      else account.checkAfter = retry
    }
    if (!response.ok) {
      // An unread body keeps its socket open until the provider closes it or the request times out.
      await response.body?.cancel().catch(() => {})
      throw new Error("Quota unavailable")
    }
    const value = await response.json()
    if (operation === "usage") {
      account.checkAfter = undefined
      const limits = parseLimits("codex", value, now)
      const spent = (["session", "week"] as const).filter(window => account[window]?.left === 0)
      account.session = limits.session
      account.week = limits.week
      account.models = limits.models
      account.checked = now
      // The provider can give quota back before the reset it announced. Only a spent window that has quota again shows it,
      // since a usage page that never showed the limit can disagree with it. A limit reached during this read still counts.
      if (limit && account.usageBlockedUntil === limit && spent.length && spent.every(window => (limits[window]?.left ?? 0) > 0)) {
        if (account.blockedUntil === limit) account.blockedUntil = 0
        account.usageBlockedUntil = undefined
      }
      const typed = account as Account & { plan?: "pro" | "promax" | "plus", resetCredits?: { available: number, applicable: number } }
      typed.plan = value.plan_type === "pro" || value.plan_type === "promax" || value.plan_type === "plus" ? value.plan_type : undefined
      const rc = value.rate_limit_reset_credits
      if (rc && typeof rc === "object") {
        const available = Number.isSafeInteger(rc.available_count) && rc.available_count >= 0 ? rc.available_count : undefined
        const applicable = Number.isSafeInteger(rc.applicable_available_count) && rc.applicable_available_count >= 0 ? rc.applicable_available_count : undefined
        typed.resetCredits = available !== undefined || applicable !== undefined ? { available: available ?? 0, applicable: applicable ?? 0 } : undefined
      } else {
        typed.resetCredits = undefined
      }
    }
    if (reset && value.outcome === "reset") {
      this.#creditsInFlight.delete(account.credentials)
      account.blockedUntil = 0
      account.usageBlockedUntil = undefined
      account.week = account.session = account.checked = undefined
    }
    return value
  }

  get resetsEnabled() {
    return this.env.TELEPROXY_ALLOW_RESETS === "1" && this.env.TELEPROXY_POOL_READ_ONLY !== "1"
  }

  #owner(kind: string, value: string) {
    const map = kind === "websocket-session" ? this.#wsOwners : this.#owners
    if (!map.size) return
    const key = affinityKey("codex", kind, value)
    if (!key) return
    const entry = map.get(key)
    if (!entry) return
    if (entry.at + affinityTtl <= Date.now()) {
      map.delete(key)
      return
    }
    if (kind === "websocket-session") {
      map.delete(key)
      map.set(key, entry)
    }
    return entry.account
  }

  #bind(kind: string, value: string, account: Account) {
    const key = affinityKey("codex", kind, value)
    if (!key) return
    const map = kind === "websocket-session" ? this.#wsOwners : this.#owners
    map.delete(key)
    if (map.size >= 4096) map.delete(map.keys().next().value!)
    map.set(key, { account, at: Date.now() })
  }

  usageLimit(headers: Headers | undefined, account: Account, resetAt?: number) {
    const now = Date.now()
    const until = resetAt && Number.isFinite(resetAt) && resetAt > now ? resetAt : now + quotaInterval
    account.usageBlockedUntil = Math.max(account.usageBlockedUntil ?? 0, until)
    account.blockedUntil = Math.max(account.blockedUntil, account.usageBlockedUntil)
    const session = headers && codexSession(headers)
    if (session) this.#bind("usage-limit", session, account)
    return account.usageBlockedUntil
  }

  // Another thread on the same depleted account can hit its pin before it sees a provider error.
  pinnedLimit(payload: ModelBody, headers: Headers) {
    const owner = this.#continuation(payload, headers)
    const now = Date.now()
    if (!owner || !canRoute(owner, now)) return
    if (owner.usageBlockedUntil && owner.usageBlockedUntil > now)
      return this.usageLimit(headers, owner, owner.usageBlockedUntil)
    // With both windows spent, the subscription is back only when the later one renews.
    const depleted = [owner.session, owner.week].filter(w => w?.left === 0 && (!w.renews || w.renews > now))
    if (depleted.length) return this.usageLimit(headers, owner, depleted.some(w => !w!.renews) ? undefined : Math.max(...depleted.map(w => w!.renews!)))
  }

  // For a conversation pinned to a depleted subscription. The pinned one is already blocked, so it never counts as another.
  pinnedUsageError(until: number, model?: string) {
    const now = Date.now()
    const others = this.accounts.some(a => canRoute(a, now) && a.blockedUntil <= now && remaining(a, now, model).left > 0)
    return usageError(until, { others })
  }

  recoverCodex({ sessionId, failedAt, model }: { sessionId?: string, failedAt?: string, model?: string }) {
    const key = affinityKey("codex", "usage-limit", sessionId)
    if (!key || !sessionId || typeof failedAt !== "string" || typeof model !== "string" || !model) return false
    const limit = this.#owners.get(key)
    const now = Date.now()
    const failed = Date.parse(failedAt)
    if (!limit || !Number.isFinite(failed) || now - limit.at > quotaInterval || Math.abs(failed - limit.at) > 90_000) return false
    const owner = this.#owner("websocket-session", sessionId)
    if (owner && owner !== limit.account) return false
    applySubscriptionEnds(this.dir, this.accounts, now)
    const candidates = this.accounts.filter(a => a.credentials.account_id !== limit.account.credentials.account_id &&
      canRoute(a, now) && accountExpiresAt(a) > now + 60_000 &&
      a.checked && now - a.checked <= quotaInterval + 60_000 &&
      [a.session, a.week].some(w => w && (!w.renews || w.renews > now)))
    const next = this.router.choose(candidates, "codex", model, undefined, now)
    if (!next) return false
    // Only the fresh turn moves. Explicit response and turn tokens keep their original owner.
    this.#owners.delete(key)
    this.#bind("websocket-session", sessionId, next)
    return true
  }

  acceptWebSocket(headers: Headers, turnState: string | undefined, account: Account) {
    const session = codexSession(headers)
    if (session) this.#bind("websocket-session", session, account)
    this.bindTurnState(turnState, account)
  }

  bindTurnState(turnState: string | null | undefined, account: Account) {
    if (turnState) this.#bind("turn-state", turnState, account)
  }

  #webSocketOwner(headers: Headers, session = codexSession(headers)) {
    if (session) return this.#owner("websocket-session", session)
  }

  #continuation(payload: ModelBody, headers: Headers, session = codexSession(headers), wsOwner?: Account | null) {
    const turnState = headers.get(turnStateHeader)
    const turnOwner = turnState ? this.#owner("turn-state", turnState) : undefined
    if (turnState && !turnOwner) return null
    const previous = payload.previous_response_id
    const responseOwner = previous ? this.#owner("response", previous) : undefined
    if (previous && !responseOwner) return null
    if (turnOwner && responseOwner && turnOwner !== responseOwner) return null
    return turnOwner || responseOwner || (wsOwner !== undefined ? (wsOwner ?? undefined) : this.#webSocketOwner(headers, session))
  }

  select(payload: ModelBody, headers: Headers, exclude = new Set<string>(), caller?: Caller) {
    return this.#select(payload, headers, exclude, caller)
  }

  async #select(payload: ModelBody, headers: Headers, exclude = new Set<string>(), caller?: Caller, wsOwner?: Account | null, session = codexSession(headers)) {
    const owner = this.#continuation(payload, headers, session, wsOwner)
    if (owner === null) return
    const model = payload.model || ""
    const key = affinityKey("codex", model, payload.prompt_cache_key || session)
    for (;;) {
      const now = Date.now()
      if (!owner && this.accounts.length > 1) applySubscriptionEnds(this.dir, this.accounts, now)
      const candidates = (owner ? [owner] : this.accounts).filter(a =>
        canRoute(a, now) && !exclude.has(a.id))
      const account = this.router.choose(candidates, "codex", model, key, now, { caller, fresh: !owner, place: !owner })
      if (!account) return
      try {
        await fresh(account, this.env, this.http)
        return account
      } catch {
        account.blockedUntil = Math.max(account.blockedUntil, Date.now() + 60_000)
      }
    }
  }

  // Unpinned requests only. When every account is signed in and out of quota, the first one is back at this time.
  // A cooldown alone (a failed refresh, a rate limit) is not a usage limit, and an account that needs a sign-in can return at any time.
  depletedUntil(payload: ModelBody, headers: Headers) {
    const now = Date.now()
    if (this.#continuation(payload, headers) !== undefined) return
    const accounts = this.accounts.filter(a => !subscriptionEnded(a, now))
    if (!accounts.length || !accounts.every(a => !a.needsLogin && ((a.usageBlockedUntil ?? 0) > now || remaining(a, now, payload.model).refill > now))) return
    const back = this.#back(accounts, now, payload.model)
    return Number.isFinite(back) ? back : undefined
  }

  #back(accounts: Account[], now: number, model?: string) {
    return Math.min(...accounts.map(a => Math.max(a.blockedUntil, remaining(a, now, model).refill)))
  }

  // The client shows this message as is, so it says why select() found no account and what ends the wait.
  unavailable(payload: ModelBody, headers: Headers) {
    const owner = this.#continuation(payload, headers)
    if (owner === null) return "Teleproxy no longer knows which Codex subscription started this conversation, so it cannot continue it. Start a new conversation."
    const now = Date.now()
    if (owner && subscriptionEnded(owner, now)) return "This conversation’s Codex subscription has ended. Start a new conversation with an active subscription."
    const accounts = owner ? [owner] : this.accounts.filter(a => !subscriptionEnded(a, now))
    if (!accounts.length && this.accounts.length) return "All Codex subscriptions have ended. Connect an active subscription."
    if (!accounts.length) return "No Codex subscription is connected. Run `everyplace teleproxy login codex <name>` to add one."
    const signedIn = accounts.filter(a => !a.needsLogin)
    const signin = accounts.length - signedIn.length
    const back = this.#back(signedIn, now, payload.model)
    const subject = owner ? "The Codex subscription this conversation is pinned to"
      : accounts.length === 1 ? "The only Codex subscription" : `All ${accounts.length} Codex subscriptions`
    const login = "Run `everyplace teleproxy login codex <name>` to sign in again."
    if (!signedIn.length) return `${subject} ${accounts.length === 1 ? "needs" : "need"} a new sign-in. ${login}`
    const wait = `${subject} ${accounts.length === 1 ? "is" : "are"} out of quota or cooling down.`
    const next = back > now && Number.isFinite(back) ? ` ${accounts.length === 1 ? "It" : "The first one"} is back ${backAt(back, now)}.` : ""
    return wait + next + (signin ? ` ${signin} of them ${signin === 1 ? "needs" : "need"} a new sign-in. ${login}` : "")
  }

  upstream(account: Account, endpoint: string, requestHeaders: Headers, query: URLSearchParams) {
    const target = new URL(codexApi + endpoint.slice(3))
    target.search = query.toString()
    const headers = auth(account, requestHeaders)
    return { target, headers }
  }

  async request(endpoint: string, query: URLSearchParams, input: Headers, body: RequestBody, signal: AbortSignal, caller?: Caller, parsedBody?: ParsedBody) {
    if (endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens") {
      if (!this.#anthropicKey) return Response.json({
        type: "error", error: { type: "permission_error", message: anthropicDisabled },
      }, { status: 403 })
      const target = new URL(endpoint, "https://api.anthropic.com")
      target.search = query.toString()
      const headers = new Headers(input)
      headers.delete("authorization")
      headers.set("x-api-key", this.#anthropicKey)
      headers.set("anthropic-version", headers.get("anthropic-version") || "2023-06-01")
      const reqBody = Buffer.isBuffer(body) ? bodyView(body) : body
      const requestInit: RequestInit & { duplex?: "half" } = {
        method: "POST", headers, body: reqBody, redirect: "manual", signal,
        ...(reqBody instanceof ReadableStream ? { duplex: "half" } : {}),
      }
      return this.http(target, requestInit)
    }
    const version = this.env.TELEPROXY_CODEX_CATALOG_VERSION
    const list = endpoint === "/v1/models" && version && !query.has("client_version")
    if (list) query = new URLSearchParams({ client_version: version })
    const chat = endpoint === "/v1/chat/completions"
    let bufferedBody = Buffer.isBuffer(body) ? body : undefined
    const parsed = parseRequestBody(bufferedBody, chat, this.env.TELEPROXY_PULLFROG_MODEL, parsedBody)
    parsedBody = undefined
    if (parsed instanceof Response) return parsed
    const { payload, streaming, includeUsage } = parsed
    if (parsed.body) {
      bufferedBody = parsed.body
      endpoint = "/v1/responses"
      input.set("accept", "text/event-stream")
    }
    const excluded = new Set<string>()
    const drains: Promise<unknown>[] = []
    // A limit body can stall. A streamed reply goes out without it, and the end of that reply drops what is left.
    const stopDrains = new AbortController()
    let streamed = false
    // A subscription whose token the provider refused: it is renewed and sent again once, before any other is chosen.
    const renewed = new Set<Account>()
    let again: Account | undefined
    const session = codexSession(input)
    const hasExplicitContinuation = Boolean(payload.previous_response_id || input.has(turnStateHeader))
    const wsOwner = hasExplicitContinuation ? undefined : (this.#webSocketOwner(input, session) ?? null)
    const continuation = hasExplicitContinuation || Boolean(wsOwner)
    try {
      for (;;) {
        let account = again
        again = undefined
        if (account) {
          try {
            await fresh(account, this.env, this.http)
          } catch {
            account.blockedUntil = Math.max(account.blockedUntil, Date.now() + 60_000)
            account = undefined
          }
        }
        account ??= await this.#select(payload, input, excluded, caller, wsOwner, session)
        if (!account) {
          if (drains.length) await Promise.allSettled(drains)
          const pinned = this.pinnedLimit(payload, input)
          if (pinned) return usageResponse(pinned, this.pinnedUsageError(pinned, payload.model))
          const depleted = this.depletedUntil(payload, input)
          if (depleted) return usageResponse(depleted)
          return Response.json({ error: { message: this.unavailable(payload, input) } }, { status: 503 })
        }
        const credentials = account.credentials
        const { target, headers } = this.upstream(account, endpoint, input, query)
        account.busy++
        let held = true
        const release = () => {
          if (!held) return
          held = false
          account.busy--
          signal.removeEventListener("abort", release)
          if (streamed) stopDrains.abort()
        }
        let result: Response
        try {
          result = await this.http(target, { method: bufferedBody ? "POST" : "GET", headers, body: bodyView(bufferedBody), redirect: "manual", signal })
        } catch (error) {
          release()
          throw error
        }
        const limited = (resetAt?: number) => this.usageLimit(input, account, resetAt)
        // The provider refused the token before reading the request, so one renewal and a second send repeat nothing.
        if (result.status === 401 && rejected(account, credentials, this.env) && !renewed.has(account)) {
          renewed.add(account)
          again = account
          release()
          const drain = result.body?.cancel()
          if (drain) drains.push(drain.catch(() => {}))
          continue
        }
        if (result.status !== 429) {
          streamed = result.ok && isEventStream(result.headers)
          if (list && result.ok) {
            try {
              const catalog: { models: { slug: string }[] } = await result.json()
              const ids = new Set(catalog.models.map(m => m.slug))
              if (this.env.TELEPROXY_PULLFROG_MODEL) ids.add("pullfrog")
              return Response.json({ object: "list", data: [...ids].map(id => ({ id, object: "model", owned_by: "openai" })) })
            } finally {
              release()
            }
          }
          if (chat) {
            try {
              const reply = await chatReply(result, streaming, includeUsage)
              return holdBusy(reply, release, signal)
            } catch (error) {
              release()
              throw error
            }
          }
          if (result.ok && endpoint === "/v1/responses") {
            this.bindTurnState(result.headers.get(turnStateHeader), account)
            return holdBusy(trackResponseIds(result, id => this.#bind("response", id, account), limited), release, signal)
          }
          return holdBusy(result, release, signal)
        }
        release()
        account.blockedUntil = Math.max(account.blockedUntil, retryAt(result.headers.get("retry-after"), Date.now()))
        excluded.add(account.id)
        // No replay of a continuation, a network failure, or a started stream.
        const now = Date.now()
        if (continuation || !this.accounts.some(a => canRoute(a, now) && !excluded.has(a.id)
          && a.blockedUntil <= now && remaining(a, now, payload.model).left > 0)) {
          if (endpoint !== "/v1/responses") return result
          if (!continuation) return trackResponseIds(result, () => {}, limited)
          return pinnedRejection(result, limited, () => {
            const until = account.usageBlockedUntil!
            const body = this.pinnedUsageError(until, payload.model)
            return body.error.resets_at === undefined ? usageResponse(until, body) : undefined
          })
        }
        // A retry can still succeed, so record exhaustion only for the account while overlapping the drain with the retry.
        const drain = endpoint === "/v1/responses"
          ? discardLimitResponse(result, resetAt => this.usageLimit(undefined, account, resetAt), stopDrains.signal)
          : result.body?.cancel()
        if (drain) drains.push(drain.catch(() => {}))
      }
    } finally {
      if (drains.length && !streamed) await Promise.allSettled(drains)
    }
  }

  async tick() {
    let index = 0
    const codex = Promise.all(Array.from({ length: Math.min(pollConcurrency, this.accounts.length) }, async () => {
      while (index < this.accounts.length) {
        const account = this.accounts[index++]
        const now = Date.now()
        // An account out of quota is still read, since the provider can give quota back early.
        const cooling = account.blockedUntil > now && account.blockedUntil !== account.usageBlockedUntil
        if (!canRoute(account, now) || cooling || (account.checkAfter ?? 0) > now) continue
        try {
          if (accountExpiresAt(account) <= now + refreshLead)
            await fresh(account, this.env, this.http, refreshLead)
          if (!account.checked || now - account.checked >= quotaInterval || (account.week?.renews ?? Infinity) <= now)
            await this.quota(account)
          await this.warm(account, now)
        } catch {
          // A provider outage for one subscription must not stop updates for the rest.
          account.checkAfter = Math.max(account.checkAfter ?? 0, now + 60_000)
        }
      }
    }))
    await Promise.allSettled([codex, pollClaude(this, this.#claudeChecks)])
  }

  reserve(id: string, week: Window, now: number) {
    if (week.left !== 100 || (week.renews && week.renews <= now)
      || (this.warmHours && !this.warmHours.has(new Date(now).getUTCHours()))) return false
    const prev = this.history[id]
    if (prev && (now - prev.at < hour || (prev.renewal ? now < prev.renewal : now - prev.at < 7 * 24 * hour))) return false
    // Reserve the week before I/O. Never repeat an ambiguous delivery after a restart.
    this.history[id] = { at: now, renewal: week.renews }
    replaceFile(this.stateFile, JSON.stringify(this.history), 0o600)
    return true
  }

  async warm(account: Account, now: number) {
    const model = this.env.TELEPROXY_CODEX_WARM_MODEL
    const week = account.week
    if (!model || !canRoute(account, now) || this.env.TELEPROXY_POOL_READ_ONLY === "1" || !week || !account.checked || now - account.checked > quotaInterval
      || !remaining(account, now, model).left) return
    await fresh(account, this.env, this.http)
    if (account.busy || account.lastUsed >= account.checked || account.blockedUntil > now || account.week !== week
      || !this.reserve(account.id, week, now)) return
    const credentials = account.credentials
    const { target, headers } = this.upstream(account, "/v1/responses",
      new Headers({ "content-type": "application/json" }), new URLSearchParams())
    const body = { model, reasoning: { effort: "low" }, instructions: "Reply with one word.", input: [{ role: "user", content: "hey" }], store: false, stream: true }
    const response = await this.http(target, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30000) })
    if (response.ok && response.body) {
      const reader = response.body.getReader()
      while (!(await reader.read()).done) { /* discard the bounded reply without logging it */ }
    } else await response.body?.cancel()
    if (response.status === 429) account.blockedUntil = retryAt(response.headers.get("retry-after"), now)
    if (response.status === 401) rejected(account, credentials, this.env)
    return response.ok
  }
}
