import { jwtVerify } from "jose"
import { ACTOR_HEADER } from "whoacted"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import { readMessagesStream, writeMessagesStream } from "ai-protocols/messages"
import { readResponsesStream, writeResponsesStream } from "ai-protocols/responses"
import { translateRequest, translateResponse, translateStream, UnsupportedFeatureError, type StreamEventOf } from "ai-protocols/translate"
import { built } from "./built.ts"
import type { Route, TeleproxyConfig } from "./config.ts"
import { actorCaller, type Caller } from "./routing.ts"
import { anthropicDisabled, keepAliveFetch, retryAfter, usageError, type ParsedBody, type RequestBody } from "./pool.ts"
import { rejected, subscriptionEnded } from "./accounts.ts"
import { upgradeResponses } from "./websocket.ts"
import { claimNodeStream, codexResponseHeaders, runNodeStreamClose, turnStateHeader, type NodeStreamMeta } from "./continuations.ts"
import { parsePromptTurns, type PromptInput } from "./prompts.ts"
import { createUpstreamRouter } from "./upstream.ts"

export { loadConfig } from "./config.ts"
export type { Route, TeleproxyConfig } from "./config.ts"

type Endpoint = keyof typeof endpoints
type SelectUpstream = ReturnType<typeof createUpstreamRouter>
type RequestInfo = { caller?: Caller, actions?: { repositoryId: string, runId: string }, path: Endpoint | "-", route: Route, client: string, bytes?: number, streamFailed?: boolean, replyTail?: ReplyTail, delivered?: boolean }

export interface TokenCounts {
  input: number
  cached: number
  output: number
  reasoning: number
}

export interface RequestMetrics {
  endpoint: Endpoint
  route: Route
  /** `actions:<repository id>` for a GitHub Actions job, else the name Codex sends as `originator`, else `unknown`. */
  client: string
  /** Counts from the reply's final usage report. Cached input is part of input and reasoning part of output. */
  tokens?: TokenCounts
  bytes: number
  durationMs: number
  failed: boolean
}
type Format = "messages" | "responses"

const endpoints = {
  // Codex asks for its model catalog with client_version; without it CLIProxyAPI returns the plain list.
  "/v1/models": { method: "GET", query: ["limit", "after_id", "before_id", "client_version"] },
  "/v1/messages": { method: "POST", query: ["beta"] },
  "/v1/responses": { method: "POST", query: [] },
  "/v1/messages/count_tokens": { method: "POST", query: ["beta"] },
  "/v1/chat/completions": { method: "POST", query: [] },
}
const forwardedRequestHeaders = ["accept", "anthropic-version", "anthropic-beta", "content-type"]
// Codex describes the request body and its thread in these, besides its x-codex-* headers.
const codexRequestHeaders = ["originator", "x-client-request-id", "x-openai-internal-codex-responses-lite", "x-openai-subagent"]
const returnedResponseHeaders = ["content-type", "cache-control", "retry-after", "request-id", "x-request-id"]
const maxBodyBytes = 32 * 1024 * 1024
const anthropicVersion = "2023-06-01"
// A reply reports its token counts near its end, after the output.
const replyTailLength = 8192
const tokenFields = {
  input: /"(?:input|prompt)_tokens": ?(\d+)/,
  cached: /"cached_tokens": ?(\d+)/,
  output: /"(?:output|completion)_tokens": ?(\d+)/,
  reasoning: /"reasoning_tokens": ?(\d+)/,
}
// JSON escapes quotes inside strings, so only the event's own type can match.
const mpleteNeedle = Buffer.from("mplete")
const completedMarker = Buffer.from('response.completed"')
const incompleteMarker = Buffer.from('response.incomplete"')
const typePrefixNoSpace = Buffer.from('"type":"')
const typePrefixSpace = Buffer.from('"type": "')
const maxPrefixCarry = typePrefixSpace.length + incompleteMarker.length - 1

class ReplyTail {
  #single: Buffer | undefined
  #ring: Buffer | undefined
  #pos = 0
  #filled = false

  push(chunk: Buffer): void {
    const len = chunk.length
    if (len === 0) return
    if (!this.#ring) {
      if (!this.#single && len <= replyTailLength) {
        this.#single = chunk
        return
      }
      this.#ring = Buffer.allocUnsafe(replyTailLength)
      if (this.#single) {
        const prev = this.#single
        this.#single = undefined
        prev.copy(this.#ring, 0)
        if (prev.length === replyTailLength) this.#filled = true
        else this.#pos = prev.length
      }
    }
    if (len >= replyTailLength) {
      chunk.copy(this.#ring, 0, len - replyTailLength, len)
      this.#pos = 0
      this.#filled = true
      return
    }
    const first = Math.min(len, replyTailLength - this.#pos)
    chunk.copy(this.#ring, this.#pos, 0, first)
    if (first < len) {
      chunk.copy(this.#ring, 0, first, len)
      this.#pos = len - first
      this.#filled = true
    } else {
      this.#pos += first
      if (this.#pos === replyTailLength) {
        this.#pos = 0
        this.#filled = true
      }
    }
  }

  toString(): string {
    if (this.#single) return this.#single.toString("latin1")
    if (!this.#ring) return ""
    if (!this.#filled) return this.#ring.toString("latin1", 0, this.#pos)
    if (this.#pos === 0) return this.#ring.toString("latin1")
    return this.#ring.toString("latin1", this.#pos) + this.#ring.toString("latin1", 0, this.#pos)
  }
}

function matchFinalPrefix(buf: Buffer, markerPos: number): boolean {
  if (markerPos >= typePrefixNoSpace.length
    && buf.compare(typePrefixNoSpace, 0, typePrefixNoSpace.length, markerPos - typePrefixNoSpace.length, markerPos) === 0) {
    return true
  }
  if (markerPos >= typePrefixSpace.length
    && buf.compare(typePrefixSpace, 0, typePrefixSpace.length, markerPos - typePrefixSpace.length, markerPos) === 0) {
    return true
  }
  return false
}

function findFinalEventEnd(buf: Buffer): number {
  let at = buf.indexOf(mpleteNeedle)
  while (at !== -1) {
    // "response.completed\"" has "mplete" at +11; "response.incomplete\"" has it at +13.
    const completedStart = at - 11
    if (completedStart >= typePrefixNoSpace.length
      && completedStart + completedMarker.length <= buf.length
      && buf.compare(completedMarker, 0, completedMarker.length, completedStart, completedStart + completedMarker.length) === 0
      && matchFinalPrefix(buf, completedStart)) {
      return completedStart + completedMarker.length
    }
    const incompleteStart = at - 13
    if (incompleteStart >= typePrefixNoSpace.length
      && incompleteStart + incompleteMarker.length <= buf.length
      && buf.compare(incompleteMarker, 0, incompleteMarker.length, incompleteStart, incompleteStart + incompleteMarker.length) === 0
      && matchFinalPrefix(buf, incompleteStart)) {
      return incompleteStart + incompleteMarker.length
    }
    at = buf.indexOf(mpleteNeedle, at + 1)
  }
  return -1
}

function hasEventBreak(buf: Buffer): boolean {
  let i = buf.indexOf(0x0a)
  while (i !== -1 && i + 1 < buf.length) {
    const next = buf[i + 1]
    if (next === 0x0a || (next === 0x0d && i + 2 < buf.length && buf[i + 2] === 0x0a)) return true
    i = buf.indexOf(0x0a, i + 1)
  }
  return false
}

function appendCarry(carry: Buffer, carryLen: number, chunk: Buffer, maxLen: number): number {
  if (chunk.length >= maxLen) {
    chunk.copy(carry, 0, chunk.length - maxLen, chunk.length)
    return maxLen
  }
  const total = carryLen + chunk.length
  if (total > maxLen) {
    const keep = maxLen - chunk.length
    carry.copy(carry, 0, carryLen - keep, carryLen)
    chunk.copy(carry, keep)
    return maxLen
  }
  chunk.copy(carry, carryLen)
  return total
}

class HttpError extends Error {
  readonly status: number
  readonly type: string
  constructor(status: number, type: string, message: string) {
    super(message)
    this.status = status
    this.type = type
  }
}

/**
 * Creates the pilot server. Call `listen` on the result yourself.
 * Logs include request metadata and, for GitHub Actions, repository and run IDs.
 */
export function createTeleproxy(
  config: TeleproxyConfig,
  log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
  onRequest?: (event: RequestMetrics) => void,
  analyze?: (body: PromptInput) => Promise<void>,
  http: typeof fetch = keepAliveFetch,
): Server {
  const tokenDigests = [digest(config.clientToken), ...(config.clientTokenHashes ?? []).map(hash => Buffer.from(hash, "hex"))]
  const selectUpstream = createUpstreamRouter(config)
  const server = createServer((req, res) => {
    const id = randomUUID()
    const started = performance.now()
    const entry: RequestInfo = { path: "-", route: "native", client: "unknown" }
    res.setHeader("x-teleproxy-request-id", id)
    res.setHeader("x-teleproxy-built", built ?? "unknown")
    res.on("close", () => {
      const { path, route, bytes, client } = entry
      const status = res.statusCode
      const ms = Math.round(performance.now() - started)
      // Codex hangs up once it has the final event, before the upstream ends the stream.
      const complete = res.writableFinished || entry.delivered === true
      const tokens = entry.replyTail === undefined ? undefined : tokenCounts(entry.replyTail.toString())
      log(JSON.stringify({ event: "request", id, ...entry.actions, method: req.method, path, route, status, ms, complete, client, tokens }))
      if (onRequest && bytes !== undefined && path !== "-") {
        try {
          onRequest({ endpoint: path, route, client, tokens, bytes, durationMs: ms, failed: !complete || status >= 400 || entry.streamFailed === true })
        } catch {
          log(JSON.stringify({ event: "usage_error" }))
        }
      }
    })
    handle(config, selectUpstream, http, tokenDigests, req, res, entry, analyze).catch((error: unknown) => {
      if (res.headersSent) return void res.destroy()
      const known = error instanceof HttpError ? error : new HttpError(502, "api_error", "upstream request failed")
      fail(res, entry.path, known)
    })
  })
  server.keepAliveTimeout = 60_000
  server.headersTimeout = 65_000
  server.on("upgrade", async (req, socket, head) => {
    const id = randomUUID()
    const started = performance.now()
    const path = req.url?.split("?", 1)[0] === "/v1/responses" ? "/v1/responses" : "-"
    const finish = (status: number, until?: number, errorBody: { error: { message: string } } | undefined = until ? usageError(until) : undefined) => {
      const ms = Math.round(performance.now() - started)
      log(JSON.stringify({ event: "upgrade", id, method: req.method, path, route: "native", status, ms, complete: status === 101 }))
      if (status !== 101 && !socket.destroyed) {
        const body = errorBody ? JSON.stringify(errorBody) : ""
        const type = body ? "Content-Type: application/json\r\n" : ""
        const retry = until ? `Retry-After: ${retryAfter(until)}\r\n` : ""
        socket.end(`HTTP/1.1 ${status} Upgrade rejected\r\nConnection: close\r\n${type}${retry}Content-Length: ${Buffer.byteLength(body)}\r\nx-teleproxy-request-id: ${id}\r\n\r\n${body}`)
      }
    }
    socket.on("error", () => socket.destroy())
    socket.once("end", () => socket.destroy())
    try {
      if (config.actions) return finish(403)
      validateClient(req, tokenDigests)
      if (path === "-") return finish(404)
      if (req.method !== "GET") return finish(405)
      if (config.route === "responses-via-messages") return finish(501)
      const headers = nativeHeaders(config, req, path)
      if (config.pool) {
        const pool = config.pool
        const account = await pool.select({}, headers, undefined, codexCaller(req))
        if (!account) {
          const pinned = pool.pinnedLimit({}, headers)
          if (pinned) return finish(429, pinned, pool.pinnedUsageError(pinned))
          const depleted = pool.depletedUntil({}, headers)
          if (depleted) return finish(429, depleted)
          return finish(503, undefined, { error: { message: pool.unavailable({}, headers) } })
        }
        let limitedUntil: number | undefined
        const credentials = account.credentials
        const target = pool.upstream(account, path, headers, new URLSearchParams())
        if (socket.destroyed) return
        account.busy++
        socket.once("close", () => { account.busy-- })
        return upgradeResponses(req, socket, head, {
          ...target, id, timeoutMs: config.timeoutMs,
          ended: () => subscriptionEnded(account, Date.now()),
          onOpen: turnState => pool.acceptWebSocket(headers, turnState, account),
          onTurnState: turnState => pool.bindTurnState(turnState, account),
          onLimit: resetAt => { limitedUntil = pool.usageLimit(headers, account, resetAt) },
          finish(status) {
            if (status === 401) rejected(account, credentials, pool.env)
            if (status === 429 && limitedUntil === undefined) account.blockedUntil = Math.max(account.blockedUntil, Date.now() + 60_000)
            const until = status === 429 ? limitedUntil : undefined
            finish(status, until, until ? pool.pinnedUsageError(until) : undefined)
          },
        })
      }
      const upstream = await selectUpstream(path, headers)
      if (!socket.destroyed) upgradeResponses(req, socket, head, {
        ...upstream, id,
        finish: status => {
          if (status === 502 || status === 504) upstream.onFailure?.()
          finish(status)
        },
        onOpen: upstream.onTurnState,
      })
    } catch (error) {
      finish(error instanceof HttpError ? error.status : 502)
    }
  })
  return server
}

function validateOrigin(req: IncomingMessage): void {
  const host = req.headers.host
  const port = req.socket.localPort
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) {
    throw new HttpError(421, "invalid_request_error", "unexpected host")
  }
  if (req.headers.origin !== undefined) throw new HttpError(403, "permission_error", "browser requests are not accepted")
}

function validateClient(req: IncomingMessage, tokenDigests: Buffer[]): void {
  validateOrigin(req)
  if (!authorized(req, tokenDigests)) throw new HttpError(401, "authentication_error", "invalid client token: the request carried no token or a wrong one. Send the TELEPROXY_CLIENT_TOKEN of this Teleproxy service as `Authorization: Bearer <token>` or `x-api-key`.")
}

// The Whoacted-Actor header is read here and never forwarded: only the names in `codexRequestHeaders` are.
function codexCaller(req: IncomingMessage): Caller | undefined {
  return actorCaller(req.headers[ACTOR_HEADER.toLowerCase()]) ?? (req.headers.originator === "codex_exec" ? { kind: "automated", source: "exec" } : undefined)
}

function nativeHeaders(config: TeleproxyConfig, req: IncomingMessage, endpoint: Endpoint) {
  const headers = new Headers()
  const codex = endpoint === "/v1/responses" || endpoint === "/v1/chat/completions"
  const names = (config.pool || config.messages) && codex
    ? ["session_id", "conversation_id", "openai-beta", turnStateHeader, "x-codex-turn-metadata"]
    : endpoint === "/v1/responses" ? [turnStateHeader] : []
  if (config.pool && codex) {
    names.push("thread-id", "session-id", ...codexRequestHeaders, ...Object.keys(req.headers).filter(name => name.startsWith("x-codex-")))
    // Other clients keep the proxy's own user agent. Only Codex names itself with an originator.
    if (req.headers.originator) names.push("user-agent")
  }
  for (const name of names) {
    const value = req.headers[name]
    if (typeof value === "string") headers.set(name, value)
  }
  return headers
}

async function handle(
  config: TeleproxyConfig,
  selectUpstream: SelectUpstream,
  http: typeof fetch,
  tokenDigests: Buffer[],
  req: IncomingMessage,
  res: ServerResponse,
  entry: RequestInfo,
  analyze?: (body: PromptInput) => Promise<void>,
): Promise<void> {
  if (config.actions) {
    validateOrigin(req)
    const path = req.url?.split("?", 1)[0]
    if (!(path === "/v1/chat/completions" && req.method === "POST" || path === "/v1/models" && req.method === "GET"))
      throw new HttpError(403, "permission_error", "route unavailable for Actions")
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1]
    const invalid = new HttpError(401, "authentication_error", "invalid job token")
    if (!token) throw invalid
    const { payload } = await jwtVerify(token, config.actions.key, {
      issuer: "everyplace-actions", audience: config.actions.machineId, algorithms: ["EdDSA"],
      typ: "teleproxy+jwt", requiredClaims: ["exp", "iat"], maxTokenAge: "2h", clockTolerance: 30,
    }).catch(() => { throw invalid })
    const { repositoryId, runId } = payload
    if (typeof repositoryId !== "string" || typeof runId !== "string") throw invalid
    entry.actions = { repositoryId, runId }
    entry.client = `actions:${repositoryId}`
  } else {
    validateClient(req, tokenDigests)
    const { originator } = req.headers
    if (typeof originator === "string" && /^[\w.-]{1,64}$/.test(originator)) entry.client = originator
    entry.caller = codexCaller(req)
  }
  const url = new URL(req.url ?? "/", "http://pilot")
  if (!Object.hasOwn(endpoints, url.pathname)) throw new HttpError(404, "not_found_error", "path not allowed")
  const endpoint = url.pathname as Endpoint
  entry.path = endpoint
  const { method, query } = endpoints[endpoint]
  if (req.method !== method) throw new HttpError(405, "invalid_request_error", `use ${method}`)

  const search = new URLSearchParams()
  for (const name of query) {
    const value = url.searchParams.get(name)
    if (value !== null) search.set(name, value)
  }

  const headers = nativeHeaders(config, req, endpoint)
  for (const name of forwardedRequestHeaders) {
    const value = req.headers[name]
    if (typeof value === "string") headers.set(name, value)
  }

  const route = translation(config.route, endpoint)
  if (method === "POST") {
    if (!headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      throw new HttpError(415, "invalid_request_error", "send application/json")
    }
    if (config.pool && (endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens") && !config.pool.anthropicEnabled) {
      throw new HttpError(403, "permission_error", anthropicDisabled)
    }
    const rawLength = req.headers["content-length"]
    if (typeof rawLength === "string") {
      const trimmed = rawLength.trim()
      if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBodyBytes) {
        throw new HttpError(413, "request_too_large", "body too large")
      }
    }
    const streamPassthrough = !route && !analyze
      && (!config.pool || endpoint === "/v1/messages" || endpoint === "/v1/messages/count_tokens")
    if (streamPassthrough) {
      const streamed = countBody(req, endpoint === "/v1/messages/count_tokens" ? undefined : size => { entry.bytes = size })
      return passthrough(config, selectUpstream, http, res, endpoint, search, headers, streamed, entry)
    }
  }

  let body: Buffer | undefined
  let parsedBody: ParsedBody | undefined
  if (method === "POST") {
    body = await readBody(req)
    if (endpoint !== "/v1/messages/count_tokens") {
      entry.bytes = body.length
      if (analyze && body.length <= 1024 * 1024) {
        const { parsed, valid, turns } = parsePromptTurns(body)
        parsedBody = { value: parsed, valid }
        if (turns.length) {
          res.once("finish", async () => {
            try {
              await analyze(turns)
            } catch {
              process.stderr.write('{"event":"prompt_analysis_error"}\n')
            }
          })
        }
      }
    }
  }

  if (!route || !body) {
    const pending = passthrough(config, selectUpstream, http, res, endpoint, search, headers, body, entry, parsedBody)
    body = undefined
    parsedBody = undefined
    return pending
  }
  entry.route = config.route
  const prepared = prepareTranslation(route.from, route.to, body, config.maxTokens, parsedBody)
  body = undefined
  return translated(config, selectUpstream, http, res, route.from, route.to, prepared, entry)
}

function translation(route: Route, endpoint: Endpoint): { from: Format, to: Format } | undefined {
  if (route === "messages-via-responses" && endpoint === "/v1/messages") return { from: "messages", to: "responses" }
  if (route === "responses-via-messages" && endpoint === "/v1/responses") return { from: "responses", to: "messages" }
  return undefined
}

const noop = () => {}

function nodeStreamChunks(meta: NodeStreamMeta): AsyncIterable<Uint8Array> {
  const { stream, onChunk, onEnd } = meta
  let attached = false
  let done = false
  let upstreamEnded = false
  let paused = false
  let failure: { error: unknown } | undefined
  const buffered: Buffer[] = []
  let bufferedBytes = 0
  let resolveNext: ((result: IteratorResult<Uint8Array>) => void) | undefined
  let rejectNext: ((reason: unknown) => void) | undefined

  const detach = () => {
    stream.off("data", onData)
    stream.off("end", onEndEvent)
    stream.off("error", onErrorEvent)
    stream.off("close", onCloseEvent)
  }

  const settleNext = (result: IteratorResult<Uint8Array>) => {
    const resolve = resolveNext
    resolveNext = undefined
    rejectNext = undefined
    resolve?.(result)
  }

  const failNext = (error: unknown) => {
    const reject = rejectNext
    resolveNext = undefined
    rejectNext = undefined
    if (reject) reject(error)
    else failure = { error }
  }

  const onData = (raw: Buffer | string) => {
    if (done) return
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    for (let i = 0; i < onChunk.length; i++) onChunk[i](chunk)
    if (chunk.length === 0) return
    if (resolveNext) {
      settleNext({ value: chunk, done: false })
      return
    }
    buffered.push(chunk)
    bufferedBytes += chunk.length
    if (!paused && bufferedBytes >= 65_536) {
      paused = true
      stream.pause()
    }
  }

  const onEndEvent = () => {
    if (done) return
    upstreamEnded = true
    done = true
    detach()
    for (let i = 0; i < onEnd.length; i++) onEnd[i]()
    runNodeStreamClose(meta)
    if (resolveNext && buffered.length === 0) settleNext({ value: undefined, done: true })
  }

  const onErrorEvent = (error: unknown) => {
    if (done) return
    done = true
    detach()
    runNodeStreamClose(meta)
    failNext(error)
  }

  const onCloseEvent = () => {
    if (done || upstreamEnded) return
    done = true
    detach()
    runNodeStreamClose(meta)
    failNext(new Error("Premature close"))
  }

  if (meta.hasPendingError) {
    done = true
    runNodeStreamClose(meta)
    failure = { error: meta.pendingError }
  } else if (meta.ended) {
    upstreamEnded = true
    done = true
    for (let i = 0; i < onEnd.length; i++) onEnd[i]()
    runNodeStreamClose(meta)
  } else if (meta.closed || stream.destroyed) {
    done = true
    runNodeStreamClose(meta)
    failure = { error: new Error("Premature close") }
  } else {
    stream.pause()
    stream.once("end", onEndEvent)
    stream.once("error", onErrorEvent)
    stream.once("close", onCloseEvent)
  }

  return {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          if (buffered.length > 0) {
            const value = buffered.length === 1 ? buffered[0] : Buffer.concat(buffered, bufferedBytes)
            buffered.length = 0
            bufferedBytes = 0
            if (paused && !done) {
              paused = false
              stream.resume()
            }
            return Promise.resolve({ value, done: false })
          }
          if (failure) {
            const { error } = failure
            failure = undefined
            return Promise.reject(error)
          }
          if (done) return Promise.resolve({ value: undefined, done: true })
          return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
            resolveNext = resolve
            rejectNext = reject
            if (!attached) {
              attached = true
              stream.on("data", onData)
              if (!done) stream.resume()
            } else if (paused) {
              paused = false
              stream.resume()
            }
          })
        },
        return(): Promise<IteratorResult<Uint8Array>> {
          if (!done) {
            done = true
            detach()
            runNodeStreamClose(meta)
            if (!stream.destroyed) {
              stream.on("error", noop)
              stream.destroy()
            }
          }
          buffered.length = 0
          bufferedBytes = 0
          failure = undefined
          settleNext({ value: undefined, done: true })
          return Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
}

async function writeStreamToResponse(stream: ReadableStream<Uint8Array>, res: ServerResponse): Promise<void> {
  const reader = stream.getReader()
  let clientClosed = false
  let resError: unknown
  let hasResError = false
  const pendingWrites: Uint8Array[] = []
  let pendingWriteBytes = 0
  let flushScheduled = false
  let drainPromise: Promise<void> | undefined
  let resolveDrain: (() => void) | undefined

  const wakeDrain = () => {
    const resolve = resolveDrain
    resolveDrain = undefined
    drainPromise = undefined
    resolve?.()
  }

  const onDrain = () => wakeDrain()

  const waitDrain = () => {
    if (clientClosed || hasResError || res.destroyed) return Promise.resolve()
    if (!drainPromise) {
      drainPromise = new Promise<void>(resolve => {
        resolveDrain = resolve
        res.once("drain", onDrain)
      })
    }
    return drainPromise
  }

  const flushWrites = (): boolean => {
    flushScheduled = false
    if (clientClosed || hasResError || res.destroyed || pendingWrites.length === 0) {
      pendingWrites.length = 0
      pendingWriteBytes = 0
      return true
    }
    const batch = pendingWrites.length === 1
      ? pendingWrites[0]
      : Buffer.concat(pendingWrites, pendingWriteBytes)
    pendingWrites.length = 0
    pendingWriteBytes = 0
    return res.write(batch)
  }

  const onTickFlush = () => {
    if (!flushScheduled) return
    if (!flushWrites()) void waitDrain()
  }

  const onResClose = () => {
    if (res.writableFinished) return
    clientClosed = true
    flushScheduled = false
    pendingWrites.length = 0
    pendingWriteBytes = 0
    wakeDrain()
    void reader.cancel(new Error("Premature close")).catch(() => {})
  }

  const onResError = (error: unknown) => {
    hasResError = true
    resError = error
    flushScheduled = false
    pendingWrites.length = 0
    pendingWriteBytes = 0
    wakeDrain()
    void reader.cancel(error).catch(() => {})
  }

  res.once("close", onResClose)
  res.once("error", onResError)

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (hasResError) throw resError
      if (clientClosed || res.destroyed) throw new Error("Premature close")
      if (done) break
      if (value.byteLength === 0) continue
      pendingWrites.push(value)
      pendingWriteBytes += value.byteLength
      if (pendingWriteBytes >= 16_384) {
        if (!flushWrites()) await waitDrain()
      } else if (!flushScheduled) {
        flushScheduled = true
        process.nextTick(onTickFlush)
      }
      if (drainPromise) await drainPromise
    }
    if (hasResError) throw resError
    if (clientClosed || res.destroyed) throw new Error("Premature close")
    if (pendingWriteBytes > 0) flushWrites()
    if (!res.writableEnded && !res.destroyed) {
      await new Promise<void>((resolve, reject) => {
        const cleanupEnd = () => {
          res.off("finish", onFinish)
          res.off("close", onEndClose)
          res.off("error", onEndError)
        }
        const onFinish = () => {
          cleanupEnd()
          resolve()
        }
        const onEndClose = () => {
          cleanupEnd()
          if (res.writableFinished) resolve()
          else reject(new Error("Premature close"))
        }
        const onEndError = (error: unknown) => {
          cleanupEnd()
          reject(error)
        }
        res.once("finish", onFinish)
        res.once("close", onEndClose)
        res.once("error", onEndError)
        res.end()
      })
    }
  } catch (error) {
    if (pendingWriteBytes > 0 && !clientClosed && !hasResError && !res.destroyed) flushWrites()
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    flushScheduled = false
    pendingWrites.length = 0
    pendingWriteBytes = 0
    res.off("drain", onDrain)
    res.off("close", onResClose)
    res.off("error", onResError)
    wakeDrain()
    reader.releaseLock()
  }
}

function createFinalWatcher(entry: RequestInfo): (chunk: Buffer) => void {
  const carry = Buffer.allocUnsafe(maxPrefixCarry * 2)
  let carryLen = 0
  let final = false
  return (chunk: Buffer) => {
    if (entry.delivered || chunk.length === 0) return
    let view = chunk
    if (!final) {
      let hit = -1
      if (carryLen > 0) {
        const headLen = Math.min(chunk.length, maxPrefixCarry)
        chunk.copy(carry, carryLen, 0, headLen)
        const boundary = carryLen + headLen === carry.length ? carry : carry.subarray(0, carryLen + headLen)
        hit = findFinalEventEnd(boundary)
        if (hit !== -1) {
          final = true
          view = chunk.subarray(Math.max(0, hit - carryLen))
          carryLen = 0
        }
      }
      if (!final) {
        hit = findFinalEventEnd(chunk)
        if (hit !== -1) {
          final = true
          view = chunk.subarray(hit)
          carryLen = 0
        } else {
          carryLen = appendCarry(carry, carryLen, chunk, maxPrefixCarry)
          return
        }
      }
    }
    if (view.length === 0) return
    if (carryLen > 0) {
      const headLen = Math.min(view.length, 2)
      view.copy(carry, carryLen, 0, headLen)
      if (hasEventBreak(carry.subarray(0, carryLen + headLen))) {
        entry.delivered = true
        return
      }
    }
    if (hasEventBreak(view)) entry.delivered = true
    else carryLen = appendCarry(carry, carryLen, view, 2)
  }
}

function pipeNodeStream(
  meta: NodeStreamMeta,
  upstream: Response,
  endpoint: Endpoint,
  res: ServerResponse,
  entry: RequestInfo,
): Promise<void> {
  const counting = upstream.ok && (endpoint === "/v1/responses" || endpoint === "/v1/chat/completions")
  const watchFinal = endpoint === "/v1/responses" && upstream.ok && upstream.headers.get("content-type")?.startsWith("text/event-stream") === true
  const tail = counting ? new ReplyTail() : undefined
  if (tail) entry.replyTail = tail
  const { stream, onChunk, onEnd } = meta
  if (meta.hasPendingError) {
    runNodeStreamClose(meta)
    return Promise.reject(meta.pendingError)
  }
  if (meta.ended) {
    for (let i = 0; i < onEnd.length; i++) onEnd[i]()
    runNodeStreamClose(meta)
    res.end()
    return Promise.resolve()
  }
  if (meta.closed || stream.destroyed) {
    runNodeStreamClose(meta)
    return Promise.reject(new Error("Premature close"))
  }
  if (res.destroyed || res.writableEnded) {
    runNodeStreamClose(meta)
    stream.on("error", noop)
    stream.destroy()
    return Promise.resolve()
  }

  const observeFinal = watchFinal ? createFinalWatcher(entry) : undefined
  const onChunkLen = onChunk.length
  const singleChunkHook = onChunkLen === 1 ? onChunk[0] : undefined
  let pendingFinal: Buffer[] | undefined

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let upstreamEnded = false
    let paused = false
    let flushScheduled = false
    const pendingWrites: Buffer[] = []
    let pendingWriteBytes = 0

    const flushWrites = () => {
      flushScheduled = false
      if (settled || res.destroyed || pendingWrites.length === 0) {
        pendingWrites.length = 0
        pendingWriteBytes = 0
        return
      }
      if (paused && !upstreamEnded) return
      const batch = pendingWrites.length === 1
        ? pendingWrites[0]
        : Buffer.concat(pendingWrites, pendingWriteBytes)
      pendingWrites.length = 0
      pendingWriteBytes = 0
      const ok = res.write(batch)
      if (observeFinal && !entry.delivered) {
        if (ok && !paused) {
          observeFinal(batch)
        } else {
          if (!pendingFinal) pendingFinal = [batch]
          else pendingFinal.push(batch)
        }
      }
      if (!ok && !paused) {
        paused = true
        stream.pause()
      }
    }

    const cleanup = () => {
      pendingWrites.length = 0
      pendingWriteBytes = 0
      stream.off("data", onData)
      stream.off("end", onStreamEnd)
      stream.off("error", onStreamError)
      stream.off("close", onStreamClose)
      res.off("drain", onDrain)
      res.off("finish", onResFinish)
      res.off("close", onResClose)
      res.off("error", onResError)
    }

    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      runNodeStreamClose(meta)
      if (error !== undefined) reject(error)
      else resolve()
    }

    const onDrain = () => {
      paused = false
      if (observeFinal && pendingFinal && pendingFinal.length > 0) {
        for (let i = 0; i < pendingFinal.length; i++) observeFinal(pendingFinal[i])
        pendingFinal.length = 0
      }
      if (!settled && pendingWrites.length > 0) flushWrites()
      if (!settled && !paused && !upstreamEnded) stream.resume()
    }

    const onData = (raw: Buffer | string) => {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      if (tail) tail.push(chunk)
      if (singleChunkHook) {
        singleChunkHook(chunk)
      } else if (onChunkLen > 1) {
        for (let i = 0; i < onChunkLen; i++) onChunk[i](chunk)
      }
      if (res.destroyed || chunk.length === 0) return
      pendingWrites.push(chunk)
      pendingWriteBytes += chunk.length
      if (!paused && pendingWriteBytes >= 16384) {
        flushWrites()
      } else if (!paused && !flushScheduled) {
        flushScheduled = true
        process.nextTick(flushWrites)
      }
    }

    const onStreamEnd = () => {
      upstreamEnded = true
      for (let i = 0; i < onEnd.length; i++) onEnd[i]()
      runNodeStreamClose(meta)
      if (pendingWrites.length > 0) flushWrites()
      if (!res.writableEnded && !res.destroyed) res.end()
      else finish()
    }

    const onStreamError = (error: unknown) => {
      finish(error)
    }

    const onStreamClose = () => {
      if (!upstreamEnded) finish(new Error("Premature close"))
    }

    const onResFinish = () => {
      finish()
    }

    const onResClose = () => {
      if (!res.writableFinished) {
        if (!stream.destroyed) {
          stream.on("error", noop)
          stream.destroy()
        }
        finish(new Error("Premature close"))
      } else {
        finish()
      }
    }

    const onResError = (error: unknown) => {
      if (!stream.destroyed) {
        stream.on("error", noop)
        stream.destroy()
      }
      finish(error)
    }

    stream.once("end", onStreamEnd)
    stream.once("error", onStreamError)
    stream.once("close", onStreamClose)
    res.on("drain", onDrain)
    res.once("finish", onResFinish)
    res.once("close", onResClose)
    res.once("error", onResError)
    stream.on("data", onData)
    if (!settled && !paused) stream.resume()
  })
}

async function passthrough(
  config: TeleproxyConfig,
  selectUpstream: SelectUpstream,
  http: typeof fetch,
  res: ServerResponse,
  endpoint: Endpoint,
  search: URLSearchParams,
  headers: Headers,
  body: RequestBody,
  entry: RequestInfo,
  parsedBody?: ParsedBody,
): Promise<void> {
  const upstream = await send(config, selectUpstream, http, res, endpoint, search, headers, body, entry.caller, parsedBody)
  body = undefined
  parsedBody = undefined
  const allowed = endpoint === "/v1/responses" ? [...returnedResponseHeaders, ...codexResponseHeaders] : returnedResponseHeaders
  res.writeHead(upstream.status, returned(upstream.headers, allowed))
  if (!upstream.body) return void res.end()
  const nodeMeta = claimNodeStream(upstream)
  if (nodeMeta) return pipeNodeStream(nodeMeta, upstream, endpoint, res, entry)
  const source = Readable.fromWeb(upstream.body as NodeReadableStream)
  const counting = upstream.ok && (endpoint === "/v1/responses" || endpoint === "/v1/chat/completions")
  const watchFinal = endpoint === "/v1/responses" && upstream.ok && upstream.headers.get("content-type")?.startsWith("text/event-stream") === true
  if (!counting && !watchFinal) return pipeline(source, res)
  const tail = counting ? new ReplyTail() : undefined
  if (tail) entry.replyTail = tail
  const observeFinal = watchFinal ? createFinalWatcher(entry) : undefined
  // The generator resumes after a chunk only once it was written to a client that is still connected.
  await pipeline(source, async function* (chunks: AsyncIterable<Buffer>) {
    for await (const chunk of chunks) {
      if (tail) tail.push(chunk)
      yield chunk
      if (observeFinal) observeFinal(chunk)
    }
  }, res)
}

/** Reads the last usage report of a Responses or Chat Completions reply. JSON escapes quotes inside strings, so output text cannot match. */
function tokenCounts(tail: string): TokenCounts | undefined {
  const usage = tail.slice(tail.lastIndexOf('"usage":'))
  const count = (field: RegExp) => Number(field.exec(usage)?.[1] ?? 0)
  if (!tokenFields.input.test(usage)) return undefined
  return { input: count(tokenFields.input), cached: count(tokenFields.cached), output: count(tokenFields.output), reasoning: count(tokenFields.reasoning) }
}

interface PreparedTranslation {
  stream: boolean
  headers: Headers
  clientPath: Endpoint
  upstreamPath: Endpoint
  body: Buffer | undefined
}

function prepareTranslation(
  from: Format,
  to: Format,
  raw: Buffer,
  maxTokens: number,
  preParsed?: { value: unknown, valid: boolean },
): PreparedTranslation {
  const notJson = `the ${from} request body is not valid JSON`
  let payload: unknown
  if (preParsed) {
    if (!preParsed.valid) throw new HttpError(400, "invalid_request_error", notJson)
    payload = preParsed.value
  } else {
    try {
      payload = JSON.parse(raw.toString("utf8"))
    } catch {
      throw new HttpError(400, "invalid_request_error", notJson)
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new HttpError(400, "invalid_request_error", "body must be a JSON object")
  const request = payload as Record<string, unknown>

  let body: unknown
  try {
    const converted = translateRequest(from, to, request, { maxTokens })
    body = to === "responses" ? { ...converted, store: false } : converted
  } catch (error) {
    const detail = error instanceof UnsupportedFeatureError ? `unsupported field ${error.path}` : `the ${from} request could not be translated to ${to}. Check that its messages, tools and content blocks follow the ${from} format`
    throw new HttpError(400, "invalid_request_error", detail)
  }

  const stream = request.stream === true
  const headers = new Headers({ "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json" })
  if (to === "messages") headers.set("anthropic-version", anthropicVersion)
  const clientPath: Endpoint = from === "messages" ? "/v1/messages" : "/v1/responses"
  const upstreamPath: Endpoint = to === "messages" ? "/v1/messages" : "/v1/responses"
  return { stream, headers, clientPath, upstreamPath, body: Buffer.from(JSON.stringify(body)) }
}

async function translated(config: TeleproxyConfig, selectUpstream: SelectUpstream, http: typeof fetch, res: ServerResponse, from: Format, to: Format, prepared: PreparedTranslation, entry: RequestInfo): Promise<void> {
  const { stream, headers, clientPath, upstreamPath } = prepared
  const upstream = await send(config, selectUpstream, http, res, upstreamPath, new URLSearchParams(), headers, prepared.body)
  prepared.body = undefined

  if (!upstream.ok) {
    const message = await upstreamErrorMessage(upstream)
    return fail(res, clientPath, new HttpError(upstream.status, errorType(upstream.status), message), returned(upstream.headers, ["retry-after"]))
  }

  if (stream) {
    if (!upstream.body) throw new HttpError(502, "api_error", "upstream sent no stream")
    const nodeMeta = claimNodeStream(upstream)
    if (res.destroyed || res.writableEnded) {
      if (nodeMeta) {
        runNodeStreamClose(nodeMeta)
        nodeMeta.stream.on("error", noop)
        nodeMeta.stream.destroy()
      } else {
        await upstream.body.cancel().catch(() => {})
      }
      return
    }
    const source = nodeMeta ? nodeStreamChunks(nodeMeta) : upstream.body
    const events = from === "messages"
      ? writeMessagesStream(translateObserved("responses", "messages", readResponsesStream(source), entry))
      : writeResponsesStream(translateObserved("messages", "responses", readMessagesStream(source), entry))
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
    await writeStreamToResponse(events, res)
    return
  }

  let reply: unknown
  try {
    reply = translateResponse(to, from, await upstream.json() as Record<string, unknown>)
  } catch {
    throw new HttpError(502, "api_error", "upstream reply could not be translated")
  }
  json(res, 200, reply)
}

/** Treats upstream read and decode failures as EOF so the translator detects a missing terminator, and records translated errors. */
function translateObserved<F extends Format, T extends Format>(
  from: F,
  to: T,
  source: AsyncIterable<StreamEventOf<F>>,
  entry: RequestInfo,
): AsyncIterable<StreamEventOf<T>> {
  return translateStream(from, to, source, {
    onSourceError: () => "eof",
    onEvent(event) {
      if (event.type === "error" || event.type === "response.failed") entry.streamFailed = true
    },
  })
}

/** Sends one request upstream with the configured credential. Refuses redirects and aborts when the client leaves. */
async function send(
  config: TeleproxyConfig,
  selectUpstream: SelectUpstream,
  http: typeof fetch,
  res: ServerResponse,
  endpoint: Endpoint,
  search: URLSearchParams,
  headers: Headers,
  body: RequestBody,
  caller?: Caller,
  parsedBody?: ParsedBody,
): Promise<Response> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, config.timeoutMs)
  res.on("close", () => {
    if (!res.writableFinished) controller.abort()
  })

  let upstream: Response
  try {
    if (config.pool) {
      upstream = await config.pool.request(endpoint, search, headers, body, controller.signal, caller, parsedBody)
    } else {
      const { target, onTurnState, onFailure } = await selectUpstream(endpoint, headers)
      target.search = search.toString()
      const reqBody = Buffer.isBuffer(body) ? bodyView(body) : body
      const init: RequestInit & { duplex?: "half" } = {
        method: body ? "POST" : "GET", headers, body: reqBody, redirect: "manual", signal: controller.signal,
        ...(reqBody instanceof ReadableStream ? { duplex: "half" } : {}),
      }
      try {
        upstream = await http(target, init)
      } catch (error) {
        if (!controller.signal.aborted || timedOut) onFailure?.()
        throw error
      }
      if (upstream.ok) onTurnState?.(upstream.headers.get(turnStateHeader))
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    const service = !config.pool ? "the configured upstream"
      : endpoint.startsWith("/v1/messages") ? "the Anthropic API" : "the Codex service (ChatGPT)"
    throw timedOut
      ? new HttpError(504, "api_error", `upstream timed out: ${service} did not answer within ${config.timeoutMs / 1000} s. No reply had started, so retrying is safe.`)
      : new HttpError(502, "api_error", `upstream unreachable: Teleproxy could not connect to ${service}. No reply had started, so retrying is safe.`)
  } finally {
    clearTimeout(timer)
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel()
    throw new HttpError(502, "api_error", "upstream redirect refused")
  }
  return upstream
}

function authorized(req: IncomingMessage, tokenDigests: Buffer[]): boolean {
  const header = req.headers.authorization
  const presented = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : req.headers["x-api-key"]
  if (typeof presented !== "string") return false
  const hash = digest(presented)
  return tokenDigests.some(expected => timingSafeEqual(hash, expected))
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest()
}

function bodyView(body: Buffer): Uint8Array<ArrayBuffer> {
  return body.buffer instanceof ArrayBuffer
    ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    : new Uint8Array(body)
}

function countBody(req: IncomingMessage, onBytes?: (size: number) => void): ReadableStream<Uint8Array> {
  let size = 0
  onBytes?.(0)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const cleanup = () => {
        req.off("data", onData)
        req.off("end", onEnd)
        req.off("error", onError)
        req.off("aborted", onAborted)
      }
      const onData = (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > maxBodyBytes) {
          cleanup()
          req.pause()
          controller.error(new HttpError(413, "request_too_large", "body too large"))
          return
        }
        onBytes?.(size)
        controller.enqueue(chunk)
        if ((controller.desiredSize ?? 0) <= 0) req.pause()
      }
      const onEnd = () => {
        cleanup()
        controller.close()
      }
      const onError = (error: Error) => {
        cleanup()
        controller.error(error)
      }
      const onAborted = () => {
        cleanup()
        controller.error(new Error("request aborted"))
      }
      req.on("data", onData)
      req.on("end", onEnd)
      req.on("error", onError)
      req.on("aborted", onAborted)
    },
    pull() {
      req.resume()
    },
    cancel() {
      req.destroy()
    },
  })
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const cleanup = () => {
      req.off("data", onData)
      req.off("end", onEnd)
      req.off("error", onError)
      req.off("aborted", onAborted)
    }
    const onData = (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > maxBodyBytes) {
        cleanup()
        req.pause()
        reject(new HttpError(413, "request_too_large", "body too large"))
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      cleanup()
      resolve(chunks.length === 1 ? chunks[0] : chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, size))
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onAborted = () => {
      cleanup()
      reject(new Error("request aborted"))
    }
    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
    req.on("aborted", onAborted)
  })
}

/** Decodes at most `limit` characters as `text()` would, then drops the rest of the body. */
async function readPrefix(response: Response, limit: number): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (text.length < limit) {
    const { done, value } = await reader.read()
    if (done) return (text + decoder.decode()).slice(0, limit)
    text += decoder.decode(value, { stream: true })
  }
  void reader.cancel().catch(() => {})
  return text.slice(0, limit)
}

async function upstreamErrorMessage(upstream: Response): Promise<string> {
  const fallback = `upstream returned HTTP ${upstream.status}`
  try {
    const parsed = JSON.parse(await readPrefix(upstream, 65_536)) as { error?: { message?: unknown } }
    const message = parsed.error?.message
    return typeof message === "string" && message ? message.slice(0, 500) : fallback
  } catch {
    return fallback
  }
}

function errorType(status: number): string {
  const types: Record<number, string> = {
    400: "invalid_request_error",
    401: "authentication_error",
    403: "permission_error",
    404: "not_found_error",
    413: "request_too_large",
    429: "rate_limit_error",
    529: "overloaded_error",
  }
  return types[status] ?? (status >= 500 ? "api_error" : "invalid_request_error")
}

function returned(headers: Headers, names: string[]): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of names) {
    const value = headers.get(name)
    if (value !== null) picked[name] = value
  }
  return picked
}

function fail(res: ServerResponse, path: Endpoint | "-", error: HttpError, extra: Record<string, string> = {}): void {
  const body = path === "/v1/messages" || path === "/v1/messages/count_tokens"
    ? { type: "error", error: { type: error.type, message: error.message } }
    : { error: { type: error.type, message: error.message, code: null } }
  res.setHeader("connection", "close")
  json(res, error.status, body, extra)
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { ...extra, "content-type": "application/json", "content-length": Buffer.byteLength(text) })
  res.end(text)
}
