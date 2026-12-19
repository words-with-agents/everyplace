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
import type { Route, TeleproxyConfig } from "./config.ts"
import { actorCaller, type Caller } from "./routing.ts"
import { anthropicDisabled, keepAliveFetch, retryAfter, usageError, type RequestBody } from "./pool.ts"
import { upgradeResponses } from "./websocket.ts"
import { codexResponseHeaders, turnStateHeader } from "./continuations.ts"
import { parsePromptTurns, type PromptInput } from "./prompts.ts"
import { createUpstreamRouter } from "./upstream.ts"

export { loadConfig } from "./config.ts"
export type { Route, TeleproxyConfig } from "./config.ts"

type Endpoint = keyof typeof endpoints
type SelectUpstream = ReturnType<typeof createUpstreamRouter>
type RequestInfo = { caller?: Caller, actions?: { repositoryId: string, runId: string }, path: Endpoint | "-", route: Route, client: string, bytes?: number, streamFailed?: boolean, replyTail?: string, delivered?: boolean }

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
const finalResponsesEvent = /"type": ?"response\.(?:completed|incomplete)"/
const finalResponsesEventLength = '"type": "response.incomplete"'.length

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
    res.on("close", () => {
      const { path, route, bytes, client } = entry
      const status = res.statusCode
      const ms = Math.round(performance.now() - started)
      // Codex hangs up once it has the final event, before the upstream ends the stream.
      const complete = res.writableFinished || entry.delivered === true
      const tokens = entry.replyTail === undefined ? undefined : tokenCounts(entry.replyTail)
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
    const finish = (status: number, until?: number, limit = until ? usageError(until) : undefined) => {
      const ms = Math.round(performance.now() - started)
      log(JSON.stringify({ event: "upgrade", id, method: req.method, path, route: "native", status, ms, complete: status === 101 }))
      if (status !== 101 && !socket.destroyed) {
        const body = limit ? JSON.stringify(limit) : ""
        const type = until ? `Content-Type: application/json\r\nRetry-After: ${retryAfter(until)}\r\n` : ""
        socket.end(`HTTP/1.1 ${status} Upgrade rejected\r\nConnection: close\r\n${type}Content-Length: ${body.length}\r\nx-teleproxy-request-id: ${id}\r\n\r\n${body}`)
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
          return finish(depleted ? 429 : 503, depleted)
        }
        let limitedUntil: number | undefined
        const target = pool.upstream(account, path, headers, new URLSearchParams())
        if (socket.destroyed) return
        account.busy++
        socket.once("close", () => { account.busy-- })
        return upgradeResponses(req, socket, head, {
          ...target, id, timeoutMs: config.timeoutMs,
          onOpen: turnState => pool.acceptWebSocket(headers, turnState, account),
          onTurnState: turnState => pool.bindTurnState(turnState, account),
          onLimit: resetAt => { limitedUntil = pool.usageLimit(headers, account, resetAt) },
          finish(status) {
            if (status === 401) account.needsLogin = true
            if (status === 429) account.blockedUntil = Math.max(account.blockedUntil, Date.now() + 60_000)
            const until = status === 429 ? limitedUntil : undefined
            finish(status, until, until ? pool.pinnedUsageError(until) : undefined)
          },
        })
      }
      const upstream = await selectUpstream(path, headers)
      if (!socket.destroyed) upgradeResponses(req, socket, head, { ...upstream, id, finish, onOpen: upstream.onTurnState })
    } catch (error) {
      finish(error instanceof HttpError ? error.status : 502)
    }
  })
  return server
}

function validateOrigin(req: IncomingMessage): void {
  const port = req.socket.localPort
  if (!new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]).has(req.headers.host ?? "")) {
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
  let parsedBody: { value: unknown, valid: boolean } | undefined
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
    const pending = passthrough(config, selectUpstream, http, res, endpoint, search, headers, body, entry)
    body = undefined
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
): Promise<void> {
  const upstream = await send(config, selectUpstream, http, res, endpoint, search, headers, body, entry.caller)
  body = undefined
  const allowed = endpoint === "/v1/responses" ? [...returnedResponseHeaders, ...codexResponseHeaders] : returnedResponseHeaders
  res.writeHead(upstream.status, returned(upstream.headers, allowed))
  if (!upstream.body) return void res.end()
  const source = Readable.fromWeb(upstream.body as NodeReadableStream)
  const counting = upstream.ok && (endpoint === "/v1/responses" || endpoint === "/v1/chat/completions")
  const watchFinal = endpoint === "/v1/responses" && upstream.ok && upstream.headers.get("content-type")?.startsWith("text/event-stream") === true
  if (!counting && !watchFinal) return pipeline(source, res)
  if (counting) entry.replyTail = ""
  // The generator resumes after a chunk only once it was written to a client that is still connected.
  await pipeline(source, async function* (chunks: AsyncIterable<Buffer>) {
    let text = ""
    let final = false
    for await (const chunk of chunks) {
      if (counting) entry.replyTail = (entry.replyTail + chunk.subarray(-replyTailLength).toString("latin1")).slice(-replyTailLength)
      yield chunk
      if (!watchFinal || entry.delivered) continue
      text += chunk.toString("latin1")
      if (!final) {
        const at = text.search(finalResponsesEvent)
        final = at !== -1
        text = text.slice(final ? at : -finalResponsesEventLength)
      }
      if (final && /\r?\n\r?\n/.test(text)) entry.delivered = true
      else if (final) text = text.slice(-3)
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
    const events = from === "messages"
      ? writeMessagesStream(translateObserved("responses", "messages", readResponsesStream(upstream.body), entry))
      : writeResponsesStream(translateObserved("messages", "responses", readMessagesStream(upstream.body), entry))
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
    await pipeline(Readable.fromWeb(events as NodeReadableStream), res)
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
async function* translateObserved<F extends Format, T extends Format>(
  from: F,
  to: T,
  source: AsyncIterable<StreamEventOf<F>>,
  entry: RequestInfo,
): AsyncGenerator<StreamEventOf<T>> {
  const safe: AsyncIterable<StreamEventOf<F>> = {
    [Symbol.asyncIterator]() {
      const iterator = source[Symbol.asyncIterator]()
      return {
        async next() {
          try {
            return await iterator.next()
          } catch {
            return { value: undefined, done: true }
          }
        },
        return() {
          return iterator.return ? iterator.return() : Promise.resolve({ value: undefined, done: true })
        },
      }
    },
  }
  for await (const event of translateStream(from, to, safe)) {
    if (event.type === "error" || event.type === "response.failed") entry.streamFailed = true
    yield event
  }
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
      upstream = await config.pool.request(endpoint, search, headers, body, controller.signal, caller)
    } else {
      const { target, onTurnState } = await selectUpstream(endpoint, headers)
      target.search = search.toString()
      const reqBody = Buffer.isBuffer(body) ? bodyView(body) : body
      const init: RequestInit & { duplex?: "half" } = {
        method: body ? "POST" : "GET", headers, body: reqBody, redirect: "manual", signal: controller.signal,
        ...(reqBody instanceof ReadableStream ? { duplex: "half" } : {}),
      }
      upstream = await http(target, init)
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

async function upstreamErrorMessage(upstream: Response): Promise<string> {
  const fallback = `upstream returned HTTP ${upstream.status}`
  try {
    const parsed = JSON.parse((await upstream.text()).slice(0, 65_536)) as { error?: { message?: unknown } }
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
