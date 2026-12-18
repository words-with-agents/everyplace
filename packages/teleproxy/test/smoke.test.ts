// Synthetic end-to-end smoke test. Starts a mock upstream and real pilot processes on loopback.
// No network access, real credentials or files outside the OS temp directory are used.
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { AddressInfo } from "node:net"
import { after, before, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { readMessagesStream } from "ai-protocols/messages"
import { readResponsesStream } from "ai-protocols/responses"
import { loadConfig } from "../src/config.ts"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const clientToken = `client-${randomBytes(24).toString("hex")}`
const upstreamKey = `upstream-${randomBytes(24).toString("hex")}`
const prompt = `prompt-marker-${randomBytes(8).toString("hex")}`
const output = `output-marker-${randomBytes(8).toString("hex")}`

interface Seen { path: string, search: string, headers: IncomingHttpHeaders, body: Record<string, unknown> | undefined }
interface Pilot { url: string, port: number, child: ChildProcess, logs: () => string }
interface Reply { status: number, headers: IncomingHttpHeaders, text: string }

const seen: Seen[] = []
const pilots: Pilot[] = []
let leaked = false
let hangClosed: () => void = () => {}
let dropUpstream: () => void = () => {}
let mock: Server
let mockUrl: string

// Upstream fixtures. Native passthrough must return these bytes unchanged.
const messagesReply = {
  id: "msg_mock", type: "message", role: "assistant", model: "mock-model",
  content: [{ type: "text", text: output }], stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 2 },
}
const messagesEvents = [
  { type: "message_start", message: { ...messagesReply, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: output } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
]
const outputItem = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: output, annotations: [] }] }
const responsesReply = {
  id: "resp_mock", object: "response", created_at: 1, status: "completed", error: null, incomplete_details: null, model: "mock-model",
  output: [outputItem], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
}
const chatUsage = { prompt_tokens: 7, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 2 }, total_tokens: 12 }
const part = { item_id: "msg_1", output_index: 0, content_index: 0 }
const responsesEvents = [
  { type: "response.created", response: { ...responsesReply, status: "in_progress", output: [], usage: null } },
  { type: "response.output_item.added", output_index: 0, item: { ...outputItem, status: "in_progress", content: [] } },
  { type: "response.content_part.added", ...part, part: { type: "output_text", text: "", annotations: [] } },
  { type: "response.output_text.delta", ...part, delta: output },
  { type: "response.output_text.done", ...part, text: output },
  { type: "response.content_part.done", ...part, part: outputItem.content[0] },
  { type: "response.output_item.done", output_index: 0, item: outputItem },
  { type: "response.completed", response: responsesReply },
].map((event, sequence_number) => ({ ...event, sequence_number }))

const sse = (events: Array<{ type: string }>) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
const messagesSse = sse(messagesEvents)
const responsesSse = sse(responsesEvents)

async function readAll(stream: AsyncIterable<Buffer>, onFirstChunk?: () => void): Promise<string> {
  let text = ""
  for await (const chunk of stream) {
    text += chunk.toString("utf8")
    onFirstChunk?.()
    onFirstChunk = undefined
  }
  return text
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "request-id": "req_mock", "set-cookie": "upstream=1" })
  res.end(JSON.stringify(body))
}

async function upstream(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://mock")
  if (url.pathname === "/leak") {
    leaked = true
    return sendJson(res, 200, {})
  }
  const raw = await readAll(req)
  const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined
  seen.push({ path: url.pathname, search: url.search, headers: req.headers, body })
  if (req.headers.authorization !== `Bearer ${upstreamKey}`) return sendJson(res, 401, { error: { message: "bad upstream key" } })
  if (url.pathname === "/v1/models") return sendJson(res, 200, { data: [{ id: "mock-model", type: "model" }] })

  if (url.pathname === "/v1/messages/count_tokens") return sendJson(res, 200, { input_tokens: 3 })
  if (url.pathname === "/v1/chat/completions") {
    const usage = body?.model === "counted" ? chatUsage : undefined
    if (!body?.stream) return sendJson(res, 200, { choices: [{ message: { content: output } }], usage })
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (usage) return res.end(`data: {"choices":[],"usage":null}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`)
    return res.end('data: {"choices":[]}\n\ndata: [DONE]\n\n')
  }
  const events = url.pathname === "/v1/messages" ? messagesEvents : responsesEvents
  switch (body?.model) {
    case "fail-500": return sendJson(res, 500, { error: { type: "api_error", message: "mock exploded" } })
    case "fail-redirect":
      res.writeHead(307, { location: `${mockUrl}/leak` })
      return res.end()
    case "slow": return void setTimeout(() => sendJson(res, 200, {}), 3000).unref()
    case "hang":
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(sse(events.slice(0, 1)))
      res.on("close", () => hangClosed())
      return
    case "linger":
      res.writeHead(200, { "content-type": "text/event-stream" })
      return void res.write(responsesSse)
    case "truncate":
      res.writeHead(200, { "content-type": "text/event-stream" })
      return res.end(sse(events.slice(0, 3)))
    case "drop":
    case "drop-utf8":
    case "truncate-utf8": {
      res.writeHead(200, { "content-type": "text/event-stream" })
      const prefix = body.model !== "drop"
        ? Buffer.concat([Buffer.from(sse(events.slice(0, 3)) + 'data: {"text":"'), Buffer.from("€").subarray(0, 2)])
        : sse(events.slice(0, 3))
      if (body.model === "truncate-utf8") return res.end(prefix)
      dropUpstream = () => res.destroy()
      res.write(prefix)
      return
    }
  }
  if (body?.stream === true) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    return res.end(url.pathname === "/v1/messages" ? messagesSse : responsesSse)
  }
  return sendJson(res, 200, url.pathname === "/v1/messages" ? messagesReply : responsesReply)
}

async function startPilot(env: Record<string, string> = {}): Promise<Pilot> {
  const child = spawn(process.execPath, [cli], {
    env: {
      PATH: process.env.PATH,
      TELEPROXY_PORT: "0",
      TELEPROXY_CLIENT_TOKEN: clientToken,
      TELEPROXY_UPSTREAM_KEY: upstreamKey,
      TELEPROXY_UPSTREAM_URL: mockUrl,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let logs = ""
  child.stdout?.on("data", (chunk: Buffer) => { logs += chunk.toString("utf8") })
  const url = await new Promise<string>((resolve, reject) => {
    child.stderr?.on("data", (chunk: Buffer) => {
      logs += chunk.toString("utf8")
      const match = /"event":"listening","url":"([^"]+)"/.exec(logs)
      if (match) resolve(match[1])
    })
    child.once("exit", (code) => reject(new Error(`pilot exited with ${code}: ${logs}`)))
  })
  const pilot = { url, port: Number(new URL(url).port), child, logs: () => logs }
  pilots.push(pilot)
  return pilot
}

function call(base: string, path: string, options: { method?: string, body?: unknown, headers?: Record<string, string>, onFirstChunk?: () => void } = {}): Promise<Reply> {
  const { method = "POST", body, headers = {}, onFirstChunk } = options
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, base), {
      method,
      headers: { authorization: `Bearer ${clientToken}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    }, (res) => readAll(res, onFirstChunk).then((text) => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }), reject))
    req.on("error", reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

async function events<T>(reader: (source: AsyncIterable<string>) => AsyncIterable<T>, text: string): Promise<T[]> {
  const list: T[] = []
  for await (const event of reader((async function* () { yield text })())) list.push(event)
  return list
}

const lastSeen = () => seen[seen.length - 1]
const ask = { model: "mock-model", max_tokens: 50, system: "Be brief.", messages: [{ role: "user", content: prompt }] }
const askResponses = { model: "mock-model", input: prompt }

describe("teleproxy pilot smoke", () => {
  let native: Pilot
  let messagesViaResponses: Pilot
  let responsesViaMessages: Pilot

  before(async () => {
    mock = createServer((req, res) => void upstream(req, res))
    await new Promise<void>((resolve) => mock.listen(0, "127.0.0.1", resolve))
    mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`
    ;[native, messagesViaResponses, responsesViaMessages] = await Promise.all([
      startPilot(),
      startPilot({ TELEPROXY_ROUTE: "messages-via-responses" }),
      startPilot({ TELEPROXY_ROUTE: "responses-via-messages", TELEPROXY_MAX_TOKENS: "777" }),
    ])
  })

  after(() => {
    for (const pilot of pilots) pilot.child.kill("SIGKILL")
    mock?.closeAllConnections()
    mock?.close()
  })

  test("refuses bad settings without echoing them", async () => {
    const base = { TELEPROXY_CLIENT_TOKEN: clientToken, TELEPROXY_UPSTREAM_KEY: upstreamKey, TELEPROXY_UPSTREAM_URL: "https://upstream.invalid" }
    assert.equal(loadConfig(base).host, "127.0.0.1")
    const bad: Array<Record<string, string>> = [
      { TELEPROXY_HOST: "0.0.0.0" },
      { TELEPROXY_CLIENT_TOKEN: "short" },
      { TELEPROXY_UPSTREAM_KEY: "" },
      { TELEPROXY_UPSTREAM_KEY: clientToken },
      { TELEPROXY_UPSTREAM_URL: "http://upstream.invalid" },
      { TELEPROXY_UPSTREAM_URL: `https://user:${upstreamKey}@upstream.invalid` },
      { TELEPROXY_CODEX_FALLBACK_PORT: "28318" },
      { TELEPROXY_CODEX_FALLBACK_KEY_FILE: upstreamKey },
      { TELEPROXY_ROUTE: "everything" },
    ]
    for (const override of bad) {
      assert.throws(() => loadConfig({ ...base, ...override }), (error: Error) => !error.message.includes(clientToken) && !error.message.includes(upstreamKey))
    }
    const child = spawn(process.execPath, [cli], { env: { PATH: process.env.PATH, ...base, TELEPROXY_HOST: "0.0.0.0" }, stdio: "ignore" })
    assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 78)
  })

  test("uses a separate Codex standby only while the primary tunnel is down", async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-failover-"))
    t.after(() => rmSync(dir, { recursive: true }))
    const keyFile = join(dir, "standby")
    const primaryKey = randomBytes(32).toString("hex")
    writeFileSync(keyFile, upstreamKey, { mode: 0o600 })
    let online = false
    let prompts = 0
    const primary = createServer((req, res) => {
      if (!online) return res.destroy()
      if (req.method === "HEAD") {
        assert.equal(req.headers.authorization, undefined)
        return res.writeHead(404).end()
      }
      assert.equal(req.headers.authorization, `Bearer ${primaryKey}`)
      if (req.method === "POST") {
        prompts++
        return res.destroy()
      }
      res.writeHead(429).end()
    })
    await new Promise<void>(resolve => primary.listen(0, "127.0.0.1", resolve))
    t.after(() => { primary.closeAllConnections(); primary.close() })
    const env = {
      TELEPROXY_UPSTREAM_KEY: primaryKey,
      TELEPROXY_UPSTREAM_URL: `http://127.0.0.1:${(primary.address() as AddressInfo).port}`,
      TELEPROXY_CODEX_FALLBACK_PORT: new URL(mockUrl).port,
      TELEPROXY_CODEX_FALLBACK_KEY_FILE: keyFile,
    }
    const config = { ...env, TELEPROXY_CLIENT_TOKEN: clientToken }
    assert.throws(() => loadConfig({ ...config, TELEPROXY_UPSTREAM_KEY: upstreamKey }), /separate Codex fallback token/)
    assert.throws(() => loadConfig({ ...config, TELEPROXY_PORT: env.TELEPROXY_CODEX_FALLBACK_PORT }), /separate Codex fallback port/)
    const pilot = await startPilot(env)
    const models = () => call(pilot.url, "/v1/models?client_version=1", { method: "GET" })
    const respond = () => call(pilot.url, "/v1/responses", { body: askResponses })
    const before = seen.length
    assert.equal((await models()).status, 200)
    assert.equal(lastSeen().search, "?client_version=1")
    assert.equal((await respond()).status, 200)
    assert.equal(lastSeen().headers.authorization, `Bearer ${upstreamKey}`)
    assert.equal((await call(pilot.url, "/v1/messages", { body: ask })).status, 502)
    online = true
    assert.equal((await models()).status, 429)
    assert.equal((await respond()).status, 502)
    assert.equal(prompts, 1)
    assert.equal(seen.length, before + 2)
    assert.ok(!pilot.logs().includes(upstreamKey))
  })

  test("keeps Messages and token counting on their own listener while moving Codex", async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-messages-"))
    t.after(() => rmSync(dir, { recursive: true }))
    const keyFile = join(dir, "messages")
    const key = randomBytes(32).toString("hex")
    writeFileSync(keyFile, key, { mode: 0o600 })
    const paths: string[] = []
    const messages = createServer((req, res) => {
      paths.push(req.url!)
      assert.equal(req.headers.authorization, `Bearer ${key}`)
      assert.equal(req.headers.session_id, undefined)
      assert.equal(req.headers["x-api-key"], undefined)
      res.writeHead(200).end()
    })
    await new Promise<void>(resolve => messages.listen(0, "127.0.0.1", resolve))
    t.after(() => { messages.closeAllConnections(); messages.close() })
    const env = {
      TELEPROXY_MESSAGES_PORT: String((messages.address() as AddressInfo).port),
      TELEPROXY_MESSAGES_KEY_FILE: keyFile,
    }
    const config = { ...env, TELEPROXY_CLIENT_TOKEN: clientToken, TELEPROXY_UPSTREAM_URL: mockUrl, TELEPROXY_UPSTREAM_KEY: upstreamKey }
    assert.throws(() => loadConfig({ ...config, TELEPROXY_MESSAGES_KEY_FILE: "" }), /Set both/)
    assert.throws(() => loadConfig({ ...config, TELEPROXY_MESSAGES_PORT: new URL(mockUrl).port }), /separate Messages port/)
    assert.throws(() => loadConfig({ ...config, TELEPROXY_ROUTE: "messages-via-responses" }), /native loopback/)
    assert.throws(() => loadConfig({ ...config, TELEPROXY_POOL_DIR: dir }), /pool or upstream/)
    const pilot = await startPilot(env)
    const headers = { session_id: "session-a" }
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"])
      assert.equal((await call(pilot.url, path + "?beta=true", { body: ask, headers })).status, 200)
    assert.deepEqual(paths, ["/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"])
    assert.equal((await call(pilot.url, "/v1/models", { method: "GET" })).status, 200)
    for (const path of ["/v1/responses", "/v1/chat/completions"]) {
      assert.equal((await call(pilot.url, path, { body: askResponses, headers })).status, 200)
      assert.equal(lastSeen().headers.session_id, headers.session_id)
      assert.equal(lastSeen().headers.authorization, `Bearer ${upstreamKey}`)
    }
    assert.ok(!pilot.logs().includes(key))
  })

  test("rejects unauthorized requests before reaching upstream", async () => {
    const before = seen.length
    const cases: Array<[number, Parameters<typeof call>[2] & { path?: string }]> = [
      [401, { body: ask, headers: { authorization: "" } }],
      [401, { body: ask, headers: { authorization: "Bearer wrong-token" } }],
      [401, { body: ask, headers: { authorization: "", "x-api-key": "wrong-token" } }],
      [403, { body: ask, headers: { origin: "https://evil.invalid" } }],
      [421, { body: ask, headers: { host: "evil.invalid" } }],
      [404, { body: ask, path: "/v1/unknown" }],
      [404, { method: "GET", path: "/v1/../admin" }],
      [405, { method: "GET" }],
      [415, { body: ask, headers: { "content-type": "text/plain" } }],
    ]
    for (const [status, options] of cases) {
      const reply = await call(native.url, options.path ?? "/v1/messages", options)
      assert.equal(reply.status, status, `${status} for ${JSON.stringify(options.headers ?? options.path ?? options.method)}`)
      assert.ok(!reply.text.includes(clientToken))
      if (status === 401) {
        assert.match(JSON.parse(reply.text).error.message, /^invalid client token: the request carried no token or a wrong one\./)
        assert.ok(!reply.text.includes("wrong-token"))
      }
    }
    assert.equal(seen.length, before, "no rejected request reached upstream")
  })

  test("passes Messages JSON and SSE through unchanged with only the upstream credential", async () => {
    const headers = {
      authorization: "",
      "x-api-key": clientToken,
      cookie: "session=secret",
      "x-evil": "1",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "beta-flag",
    }
    const reply = await call(native.url, "/v1/messages?beta=true&leak=1", { body: ask, headers })
    assert.equal(reply.status, 200)
    assert.deepEqual(JSON.parse(reply.text), messagesReply)
    assert.equal(reply.headers["request-id"], "req_mock")
    assert.equal(reply.headers["set-cookie"], undefined)
    const sent = lastSeen()
    assert.equal(sent.path, "/v1/messages")
    assert.equal(sent.search, "?beta=true")
    assert.equal(sent.headers.authorization, `Bearer ${upstreamKey}`)
    assert.equal(sent.headers["anthropic-beta"], "beta-flag")
    for (const name of ["x-api-key", "cookie", "x-evil", "origin"]) assert.equal(sent.headers[name], undefined, name)
    assert.ok(!JSON.stringify(sent.headers).includes(clientToken))

    const stream = await call(native.url, "/v1/messages", { body: { ...ask, stream: true } })
    assert.match(String(stream.headers["content-type"]), /text\/event-stream/)
    assert.equal(stream.text, messagesSse)
  })

  test("passes Responses JSON and SSE through unchanged and lists models", async () => {
    const reply = await call(native.url, "/v1/responses", { body: askResponses })
    assert.deepEqual(JSON.parse(reply.text), responsesReply)
    const stream = await call(native.url, "/v1/responses", { body: { ...askResponses, stream: true } })
    assert.equal(stream.text, responsesSse)
    const models = await call(native.url, "/v1/models?limit=5&x=1", { method: "GET" })
    assert.equal(models.status, 200)
    assert.equal(JSON.parse(models.text).data[0].id, "mock-model")
    assert.equal(lastSeen().search, "?limit=5")
    await call(native.url, "/v1/models?client_version=0.177.4", { method: "GET" })
    assert.equal(lastSeen().search, "?client_version=0.177.4")
  })

  test("passes native Chat Completions, its SSE terminator and token counts through", async () => {
    const chat = { model: ask.model, messages: ask.messages }
    const reply = await call(native.url, "/v1/chat/completions", { body: chat })
    assert.equal(reply.status, 200)
    assert.equal(JSON.parse(reply.text).choices[0].message.content, output)
    assert.deepEqual(lastSeen().body, chat)
    const stream = await call(native.url, "/v1/chat/completions", { body: { ...chat, stream: true } })
    assert.equal(stream.text, 'data: {"choices":[]}\n\ndata: [DONE]\n\n')
    const count = await call(native.url, "/v1/messages/count_tokens?beta=true&ignored=1", { body: chat })
    assert.deepEqual(JSON.parse(count.text), { input_tokens: 3 })
    assert.equal(lastSeen().search, "?beta=true")
  })

  test("reports upstream failures without following redirects", async () => {
    const failed = await call(native.url, "/v1/messages", { body: { ...ask, model: "fail-500" } })
    assert.equal(failed.status, 500)
    assert.equal(JSON.parse(failed.text).error.message, "mock exploded")

    const redirected = await call(native.url, "/v1/messages", { body: { ...ask, model: "fail-redirect" } })
    assert.equal(redirected.status, 502)
    assert.equal(JSON.parse(redirected.text).error.message, "upstream redirect refused")
    assert.equal(leaked, false)

    const impatient = await startPilot({ TELEPROXY_TIMEOUT_MS: "300" })
    const slow = await call(impatient.url, "/v1/responses", { body: { ...askResponses, model: "slow" } })
    assert.equal(slow.status, 504)
    assert.equal(JSON.parse(slow.text).error.message, "upstream timed out: the configured upstream did not answer within 0.3 s. No reply had started, so retrying is safe.")

    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve))
    const closedPort = (closed.address() as AddressInfo).port
    await new Promise((resolve) => closed.close(resolve))
    const orphan = await startPilot({ TELEPROXY_UPSTREAM_URL: `http://127.0.0.1:${closedPort}` })
    const down = await call(orphan.url, "/v1/messages", { body: ask })
    assert.equal(down.status, 502)
    assert.deepEqual(JSON.parse(down.text), { type: "error", error: { type: "api_error", message: "upstream unreachable: Teleproxy could not connect to the configured upstream. No reply had started, so retrying is safe." } })
  })

  test("routes Messages clients to a Responses upstream", async () => {
    const reply = await call(messagesViaResponses.url, "/v1/messages?beta=true", { body: ask, headers: { "anthropic-beta": "beta-flag" } })
    assert.equal(reply.status, 200)
    const sent = lastSeen()
    assert.equal(sent.path, "/v1/responses")
    assert.equal(sent.search, "")
    assert.equal(sent.body?.max_output_tokens, 50)
    assert.equal(sent.body?.store, false)
    assert.equal(sent.body?.instructions, "Be brief.")
    assert.ok(JSON.stringify(sent.body?.input).includes(prompt))
    assert.equal(sent.headers["anthropic-beta"], undefined)
    const message = JSON.parse(reply.text)
    assert.equal(message.type, "message")
    assert.equal(message.content[0].text, output)

    const stream = await call(messagesViaResponses.url, "/v1/messages", { body: { ...ask, stream: true } })
    assert.equal(lastSeen().body?.store, false)
    const received = await events(readMessagesStream, stream.text)
    assert.equal(received.map((event) => event.type === "content_block_delta" && event.delta.type === "text_delta" ? event.delta.text : "").join(""), output)
    assert.equal(received.at(-1)?.type, "message_stop")

    const truncated = await call(messagesViaResponses.url, "/v1/messages", { body: { ...ask, model: "truncate", stream: true } })
    const cut = await events(readMessagesStream, truncated.text)
    assert.equal(cut.at(-1)?.type, "error", "a cut upstream stream ends with a Messages error event")

    const failed = await call(messagesViaResponses.url, "/v1/messages", { body: { ...ask, model: "fail-500" } })
    assert.equal(failed.status, 500)
    assert.deepEqual(JSON.parse(failed.text), { type: "error", error: { type: "api_error", message: "mock exploded" } })

    const count = seen.length
    const unsupported = await call(messagesViaResponses.url, "/v1/messages", { body: { ...ask, stop_sequences: ["END"] } })
    assert.equal(unsupported.status, 400)
    assert.match(JSON.parse(unsupported.text).error.message, /stop_sequences/)
    assert.equal(seen.length, count)

    const nativeBody = { ...askResponses, stream: true, store: true }
    const native = await call(messagesViaResponses.url, "/v1/responses", { body: nativeBody })
    assert.equal(native.text, responsesSse, "the other format stays native")
    assert.deepEqual(lastSeen().body, nativeBody)
  })

  test("routes Responses clients to a Messages upstream", async () => {
    const reply = await call(responsesViaMessages.url, "/v1/responses", { body: askResponses })
    assert.equal(reply.status, 200)
    const sent = lastSeen()
    assert.equal(sent.path, "/v1/messages")
    assert.equal(sent.body?.max_tokens, 777)
    assert.equal(sent.headers["anthropic-version"], "2023-06-01")
    assert.ok(JSON.stringify(sent.body?.messages).includes(prompt))
    const response = JSON.parse(reply.text)
    assert.equal(response.object, "response")
    assert.equal(response.output[0].content[0].text, output)

    const stream = await call(responsesViaMessages.url, "/v1/responses", { body: { ...askResponses, stream: true } })
    const received = await events(readResponsesStream, stream.text)
    assert.equal(received.map((event) => event.type === "response.output_text.delta" ? event.delta : "").join(""), output)
    assert.equal(received.at(-1)?.type, "response.completed")

    const failed = await call(responsesViaMessages.url, "/v1/responses", { body: { ...askResponses, model: "fail-500" } })
    assert.equal(failed.status, 500)
    assert.equal(JSON.parse(failed.text).error.message, "mock exploded")
  })

  test("reports an upstream socket drop or truncated UTF-8 as a translated SSE error in both formats", { timeout: 5000 }, async () => {
    const truncated = await call(responsesViaMessages.url, "/v1/responses", { body: { ...askResponses, model: "truncate", stream: true } })
    const expectedTypes = (await events(readResponsesStream, truncated.text)).map((event) => event.type)
    assert.equal(expectedTypes.at(-1), "response.failed")
    for (const model of ["drop", "drop-utf8", "truncate-utf8"]) {
      const onFirstChunk = model === "truncate-utf8" ? undefined : () => dropUpstream()
      const messages = await call(messagesViaResponses.url, "/v1/messages", { body: { ...ask, model, stream: true }, onFirstChunk })
      assert.equal((await events(readMessagesStream, messages.text)).at(-1)?.type, "error", model)

      const responses = await call(responsesViaMessages.url, "/v1/responses", { body: { ...askResponses, model, stream: true }, onFirstChunk })
      const types = (await events(readResponsesStream, responses.text)).map((event) => event.type)
      assert.deepEqual(types, expectedTypes, model)
    }
  })

  test("rolls back within seconds, even with a stream open", async () => {
    const pilot = await startPilot({ TELEPROXY_ROUTE: "messages-via-responses" })
    const upstreamClosed = new Promise<void>((resolve) => { hangClosed = resolve })
    const firstChunk = new Promise<void>((resolve, reject) => {
      const req = httpRequest(new URL("/v1/messages", pilot.url), {
        method: "POST",
        headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      }, (res) => {
        res.once("data", () => resolve())
        res.on("error", () => {})
      })
      req.on("error", () => {})
      req.end(JSON.stringify({ ...ask, model: "hang", stream: true }))
      setTimeout(() => reject(new Error("no first chunk")), 5000).unref()
    })
    await firstChunk

    const started = Date.now()
    const exited = new Promise<number | null>((resolve) => pilot.child.once("exit", resolve))
    pilot.child.kill("SIGTERM")
    assert.equal(await exited, 0)
    assert.ok(Date.now() - started < 4000, `stopped in ${Date.now() - started} ms`)
    await upstreamClosed
    await assert.rejects(call(pilot.url, "/v1/messages", { body: ask }), { code: "ECONNREFUSED" })

    // Clients fall back to the upstream they used before the pilot.
    const direct = await call(mockUrl, "/v1/messages", { body: ask, headers: { authorization: `Bearer ${upstreamKey}` } })
    assert.deepEqual(JSON.parse(direct.text), messagesReply)

    // Or restart on the same port without routing.
    const restarted = await startPilot({ TELEPROXY_PORT: String(pilot.port), TELEPROXY_ROUTE: "native" })
    assert.equal(restarted.url, pilot.url)
    const reply = await call(restarted.url, "/v1/messages", { body: ask })
    assert.deepEqual(JSON.parse(reply.text), messagesReply)
  })

  test("opt-in usage counts inference requests without keeping their contents", async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-metrics-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pilot = await startPilot({ TELEPROXY_USAGE_DIR: dir })
    const file = join(dir, "teleproxy.db")
    const reader = new DatabaseSync(file, { readOnly: true })
    t.after(() => reader.close())
    reader.exec("BEGIN")
    assert.equal(reader.prepare("SELECT count(*) AS rows FROM requests").get()?.rows, 0)
    await call(pilot.url, "/v1/models", { method: "GET" })
    await call(pilot.url, "/v1/messages/count_tokens", { body: ask })
    await call(pilot.url, "/v1/messages", { body: ask })
    const failure = { ...ask, model: "fail-500" }
    await call(pilot.url, "/v1/messages", { body: failure })
    const stopped = new Promise(resolve => pilot.child.once("exit", resolve))
    pilot.child.kill("SIGTERM")
    await stopped
    reader.exec("COMMIT")
    const rows = reader.prepare("SELECT endpoint, route, sum(requests) AS calls, sum(errors) AS errors, sum(bytes) AS bytes FROM requests GROUP BY endpoint, route").all()
    assert.deepEqual(rows.map(row => ({ ...row })), [{
      endpoint: "/v1/messages", route: "native", calls: 2, errors: 1,
      bytes: Buffer.byteLength(JSON.stringify(ask) + JSON.stringify(failure)),
    }])
    const stored = Buffer.concat([readFileSync(file), readFileSync(`${file}-wal`)]).toString("latin1")
    for (const secret of [clientToken, upstreamKey, prompt, output, "fail-500"]) assert.ok(!stored.includes(secret))
  })

  test("trusted analyzers count only the latest user text and cannot add arbitrary labels", async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-prompts-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const plugin = join(dir, "review.mjs")
    writeFileSync(plugin, `export async function analyzeTurns(turns) {
      if (turns.some(t => t.text.includes("excluded"))) throw Error("excluded")
      if (turns.at(-1).text === "fail") throw Error("${prompt}")
      if (turns.at(-1).text === "drain") {
        await new Promise(resolve => process.once("SIGTERM", resolve))
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return { signals: [
        { turn: 1, kind: "idea" },
        { turn: turns.length, kind: "request" },
        { turn: turns.length, kind: turns.at(-1).text },
      ], diagnostics: [{ turn: turns.length, code: "turn.revision" }] }
    }`)
    const pilot = await startPilot({ TELEPROXY_USAGE_DIR: dir, TELEPROXY_PROMPT_PLUGINS: plugin })
    const messages = [
      { role: "user", content: "prior" }, { role: "assistant", content: "excluded" },
      { role: "user", content: [{ type: "tool_result", content: "excluded" }, { type: "text", text: prompt }] },
    ]
    await call(pilot.url, "/v1/messages", { body: { messages, system: "excluded" } })
    await call(pilot.url, "/v1/responses", { body: { input: prompt } })
    await call(pilot.url, "/v1/responses", { body: { input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }] } })
    const system = { role: "system", content: "excluded" }
    const developer = { role: "developer", content: "excluded" }
    await call(pilot.url, "/v1/messages", { body: { messages: [...messages, system] } })
    await call(pilot.url, "/v1/responses", { body: { input: [{ role: "user", content: prompt }, developer] } })
    await call(pilot.url, "/v1/responses", { body: { input: [{ role: "user", content: prompt }, { type: "function_call_output", output: "excluded" }, developer] } })
    await call(pilot.url, "/v1/messages", { body: { messages: [...messages, { role: "user", content: [{ type: "tool_result", content: "excluded" }] }, system] } })
    const reply = await call(pilot.url, "/v1/responses", { body: { input: "fail" } })
    assert.equal(reply.status, 200)
    await call(pilot.url, "/v1/responses", { body: { input: "drain" } })
    const stopped = new Promise(resolve => pilot.child.once("exit", resolve))
    pilot.child.kill("SIGTERM")
    await stopped
    const file = join(dir, "teleproxy.db")
    const db = new DatabaseSync(file, { readOnly: true })
    const table = db.prepare("SELECT name FROM sqlite_master WHERE name='prompt_signals'").get()
    assert.ok(table)
    const rows = db.prepare("SELECT signal, sum(hits) AS hits FROM prompt_signals GROUP BY signal ORDER BY signal").all()
    db.close()
    assert.deepEqual(rows.map(row => [row.signal, row.hits]), [["idea", 4], ["request", 6], ["turn.revision", 6]])
    assert.ok(!readFileSync(file).toString("latin1").includes(prompt))
    assert.ok(!pilot.logs().includes(prompt))
    assert.match(pilot.logs(), /prompt_analysis_error/)
  })

  test("usage counts tokens per client without keeping contents", async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-client-tokens-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pilot = await startPilot({ TELEPROXY_USAGE_DIR: dir })
    const codex = { originator: "codex_exec" }
    const chat = { model: "counted", messages: ask.messages }
    await call(pilot.url, "/v1/responses", { body: { ...askResponses, stream: true }, headers: codex })
    await call(pilot.url, "/v1/responses", { body: askResponses, headers: codex })
    await call(pilot.url, "/v1/responses", { body: askResponses, headers: { originator: `bad ${prompt}` } })
    await call(pilot.url, "/v1/chat/completions", { body: { ...chat, stream: true } })
    await call(pilot.url, "/v1/chat/completions", { body: chat })
    // Neither a reply without a usage report nor a failed one adds a row.
    await call(pilot.url, "/v1/chat/completions", { body: { ...chat, model: ask.model } })
    await call(pilot.url, "/v1/responses", { body: { ...askResponses, model: "fail-500" }, headers: codex })
    const stopped = new Promise(resolve => pilot.child.once("exit", resolve))
    pilot.child.kill("SIGTERM")
    await stopped
    const file = join(dir, "teleproxy.db")
    const db = new DatabaseSync(file, { readOnly: true })
    t.after(() => db.close())
    const rows = db.prepare("SELECT endpoint, client, requests, input, cached, output, reasoning FROM client_tokens ORDER BY endpoint, client").all()
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { endpoint: "/v1/chat/completions", client: "unknown", requests: 2, input: 14, cached: 8, output: 10, reasoning: 4 },
      { endpoint: "/v1/responses", client: "codex_exec", requests: 2, input: 6, cached: 0, output: 4, reasoning: 0 },
      { endpoint: "/v1/responses", client: "unknown", requests: 1, input: 3, cached: 0, output: 2, reasoning: 0 },
    ])
    const logged = pilot.logs().split("\n").filter(line => line.includes('"event":"request"')).map(line => JSON.parse(line) as { client: string, tokens?: object })
    assert.equal(logged[0].client, "codex_exec")
    assert.deepEqual(logged[0].tokens, { input: 3, cached: 0, output: 2, reasoning: 0 })
    assert.equal(logged.at(-1)?.tokens, undefined)
    assert.ok(!Buffer.concat([readFileSync(file), Buffer.from(pilot.logs())]).toString("latin1").includes(prompt))
  })

  test("usage counts translated SSE errors despite HTTP 200", async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-stream-metrics-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    for (const [route, endpoint, body] of [
      ["messages-via-responses", "/v1/messages", ask],
      ["responses-via-messages", "/v1/responses", askResponses],
    ] as const) {
      const usageDir = join(dir, route)
      const pilot = await startPilot({ TELEPROXY_ROUTE: route, TELEPROXY_USAGE_DIR: usageDir })
      assert.equal((await call(pilot.url, endpoint, { body: { ...body, stream: true } })).status, 200)
      assert.equal((await call(pilot.url, endpoint, { body: { ...body, model: "truncate", stream: true } })).status, 200)
      const stopped = new Promise(resolve => pilot.child.once("exit", resolve))
      pilot.child.kill("SIGTERM")
      await stopped
      const db = new DatabaseSync(join(usageDir, "teleproxy.db"), { readOnly: true })
      try {
        const totals = db.prepare("SELECT sum(requests) AS requests, sum(errors) AS errors FROM requests WHERE endpoint = ? AND route = ?").get(endpoint, route)
        assert.deepEqual({ ...totals }, { requests: 2, errors: 1 }, route)
      } finally {
        db.close()
      }
    }
  })

  test("counts a Responses stream the client closed after its final event as served", { timeout: 10_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "teleproxy-closed-stream-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const pilot = await startPilot({ TELEPROXY_USAGE_DIR: dir })
    // The upstream keeps both streams open, so only the client ends them.
    const closeAfter = (model: string, marker: string) => new Promise<void>((resolve, reject) => {
      const req = httpRequest(new URL("/v1/responses", pilot.url), {
        method: "POST",
        headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      }, (res) => {
        let text = ""
        res.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8")
          if (text.includes(marker)) req.destroy()
        })
        res.on("error", () => {})
        res.on("close", resolve)
      })
      req.on("error", reject)
      req.end(JSON.stringify({ ...askResponses, model, stream: true }))
    })
    const requests = () => pilot.logs().split("\n").filter(line => line.includes('"event":"request"')).map(line => JSON.parse(line) as { complete: boolean })
    await closeAfter("linger", `${JSON.stringify(responsesEvents.at(-1))}\n\n`)
    while (requests().length < 1) await new Promise(resolve => setTimeout(resolve, 10))
    await closeAfter("hang", "response.created")
    while (requests().length < 2) await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(requests().map(line => line.complete), [true, false])

    const stopped = new Promise(resolve => pilot.child.once("exit", resolve))
    pilot.child.kill("SIGTERM")
    await stopped
    const db = new DatabaseSync(join(dir, "teleproxy.db"), { readOnly: true })
    t.after(() => db.close())
    const totals = db.prepare("SELECT sum(requests) AS requests, sum(errors) AS errors FROM requests WHERE endpoint = '/v1/responses'").get()
    assert.deepEqual({ ...totals }, { requests: 2, errors: 1 })
  })

  test("keeps credentials, prompts and outputs out of its logs", () => {
    const logs = pilots.map((pilot) => pilot.logs()).join("")
    for (const secret of [clientToken, upstreamKey, prompt, output, "session=secret"]) assert.ok(!logs.includes(secret))
    const lines = logs.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    const requests = lines.filter((line) => line.event === "request")
    assert.ok(requests.length > 20)
    for (const line of requests) assert.deepEqual(Object.keys(line).filter(key => key !== "tokens").sort(), ["client", "complete", "event", "id", "method", "ms", "path", "route", "status"])
  })
})
