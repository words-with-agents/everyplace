import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { Agent, createServer, request, type ClientRequest, IncomingMessage, type Server } from "node:http"
import { Socket, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import { test, type TestContext } from "node:test"
import { guardTurns, upgradeResponses } from "../src/websocket.ts"
import { observeWebSocketTurnState } from "../src/continuations.ts"
import { Pool } from "../src/pool.ts"
import { createTeleproxy, loadConfig, type TeleproxyConfig } from "../src/server.ts"

// The handshake example from RFC 6455, section 1.3.
const key = "dGhlIHNhbXBsZSBub25jZQ=="
const accept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
const handshake = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\nSet-Cookie: private=1\r\n\r\n`)
const clientToken = randomBytes(32).toString("hex")
const upstreamKey = randomBytes(32).toString("hex")

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function setup(t: TestContext, options: Partial<Extract<TeleproxyConfig, { upstream: URL }>> = {}) {
  const mock = createServer()
  const upstream = await listen(t, mock)
  const config = loadConfig({
    TELEPROXY_CLIENT_TOKEN: clientToken,
    TELEPROXY_UPSTREAM_KEY: upstreamKey,
    TELEPROXY_UPSTREAM_URL: upstream + "/base/",
  })
  assert.ok(config.upstream)
  const log: string[] = []
  const pilot = createTeleproxy({ ...config, ...options }, line => log.push(line))
  const url = await listen(t, pilot)
  const attempts: { req: IncomingMessage, peer: Duplex }[] = []
  mock.on("upgrade", (req, socket) => {
    attempts.push({ req, peer: socket })
    t.after(() => { socket.destroy() })
  })

  function connect(headers: Record<string, string> = {}, path = "/v1/responses?ignored=1", signal?: AbortSignal) {
    return new Promise<{ response: IncomingMessage, socket?: Duplex, head?: Buffer }>((resolve, reject) => {
      const req = request(url + path, { signal, headers: {
        connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13",
        authorization: `Bearer ${clientToken}`, cookie: "local=1", ...headers,
      } })
      req.on("error", reject)
      req.on("response", response => { response.resume(); resolve({ response }) })
      req.on("upgrade", (response, socket, head) => {
        t.after(() => { socket.destroy() })
        resolve({ response, socket, head })
      })
      req.end()
    })
  }
  return { mock, attempts, connect, log, url }
}

async function expectBytes(socket: Duplex, expected: Buffer, head: Buffer = Buffer.alloc(0)) {
  const size = expected.length - head.length
  assert.ok(size >= 0)
  if (size === 0) return assert.deepEqual(head, expected)
  let rest = socket.read(size)
  while (rest === null) {
    await once(socket, "readable")
    rest = socket.read(size)
  }
  assert.deepEqual(Buffer.concat([head, rest]), expected)
}

// Short text frames, masked on the client side.
function frame(event: unknown, masked = false) {
  const data = Buffer.from(JSON.stringify(event))
  assert.ok(data.length < 126)
  if (!masked) return Buffer.concat([Buffer.from([0x81, data.length]), data])
  const mask = randomBytes(4)
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4]
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, data])
}

test("preserves Codex session affinity through a split listener", { timeout: 5000 }, async t => {
  const { mock, attempts, connect } = await setup(t, { messages: { port: 1, key: randomBytes(32).toString("hex") } })
  mock.on("upgrade", (_, peer) => peer.write(handshake))
  const { response } = await connect({ session_id: "session-a", conversation_id: "conversation-a" })
  assert.equal(response.statusCode, 101)
  assert.equal(attempts[0].req.headers.session_id, "session-a")
  assert.equal(attempts[0].req.headers.conversation_id, "conversation-a")
  assert.equal(attempts[0].req.headers.authorization, `Bearer ${upstreamKey}`)
})

test("opens a Codex WebSocket through the standby when the primary tunnel stalls", { timeout: 5000 }, async t => {
  const standby = createServer()
  const port = Number(new URL(await listen(t, standby)).port)
  const token = randomBytes(32).toString("hex")
  const { mock, attempts, connect } = await setup(t, { timeoutMs: 500, codexFallback: { port, key: token } })
  mock.on("request", req => assert.equal(req.method, "HEAD"))
  mock.on("upgrade", (_, peer) => peer.end("HTTP/1.1 503 Unavailable\r\n\r\n"))
  standby.on("upgrade", (req, peer) => {
    t.after(() => { peer.destroy() })
    assert.equal(req.url, "/v1/responses")
    assert.equal(req.headers.authorization, `Bearer ${token}`)
    peer.write(handshake)
  })
  const { response } = await connect()
  assert.equal(response.statusCode, 101)
  assert.equal(attempts.length, 0)
})

test("keeps standby turn state on the standby after the primary recovers", { timeout: 5000 }, async t => {
  const standby = createServer()
  const port = Number(new URL(await listen(t, standby)).port)
  const standbyKey = randomBytes(32).toString("hex")
  const { mock, connect, url } = await setup(t, { codexFallback: { port, key: standbyKey } })
  const state = "x-codex-turn-state"
  const metadata = frame({ type: "response.metadata", headers: { [state]: "metadata" } })
  let primaryOnline = false
  let standbyOnline = true
  const primaryStates: (string | string[] | undefined)[] = []
  mock.on("request", (req, res) => {
    if (!primaryOnline) return res.destroy()
    if (req.method === "HEAD") return res.writeHead(401).end()
    primaryStates.push(req.headers[state])
    res.writeHead(req.headers[state] ? 409 : 200).end("primary")
  })
  standby.on("upgrade", (req, peer) => {
    t.after(() => { peer.destroy() })
    assert.equal(req.headers.authorization, `Bearer ${standbyKey}`)
    peer.write(Buffer.concat([
      Buffer.from(handshake.toString().replace("Set-Cookie", `${state}: foreground\r\nSet-Cookie`)),
      metadata,
    ]))
  })
  standby.on("request", (req, res) => {
    if (!standbyOnline) return res.destroy()
    assert.equal(req.headers.authorization, `Bearer ${standbyKey}`)
    res.writeHead(200, { [state]: "background" }).end(`standby:${req.headers[state]}`)
  })
  const { response, socket, head } = await connect()
  assert.ok(socket)
  assert.equal(response.headers[state], "foreground")
  await expectBytes(socket, metadata, head)
  const followUp = (turn?: string) => fetch(`${url}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json", ...(turn ? { [state]: turn } : {}) },
    body: JSON.stringify({ model: "mock", input: [{ type: "compaction_trigger" }] }),
  })
  primaryOnline = true
  assert.equal(await (await followUp()).text(), "primary")
  for (const turn of ["foreground", "metadata", "background"]) {
    const reply = await followUp(turn)
    assert.equal(reply.status, 200, turn)
    assert.equal(await reply.text(), `standby:${turn}`)
    assert.equal(reply.headers.get(state), "background")
  }
  standbyOnline = false
  assert.equal((await followUp("background")).status, 502)
  assert.deepEqual(primaryStates, [undefined])
})

test("probes the primary's configured base path before forwarding a Responses upgrade", { timeout: 5000 }, async t => {
  const standby = createServer()
  const port = Number(new URL(await listen(t, standby)).port)
  const { mock, connect } = await setup(t, { codexFallback: { port, key: randomBytes(32).toString("hex") } })
  const probes: (string | undefined)[] = []
  mock.on("request", (req, res) => {
    probes.push(req.url)
    assert.equal(req.method, "HEAD")
    assert.equal(req.headers.authorization, undefined)
    res.writeHead(401).end()
  })
  mock.on("upgrade", (_, peer) => peer.write(handshake))
  assert.equal((await connect()).response.statusCode, 101)
  assert.deepEqual(probes, ["/base/v1/models"])
})

test("keeps Responses turns on one WebSocket using only the upstream credential", { timeout: 5000 }, async t => {
  const { mock, attempts, connect, log } = await setup(t)
  mock.on("upgrade", (_, socket) => socket.write(handshake))
  const { response, socket } = await connect()
  assert.equal(response.statusCode, 101)
  assert.ok(socket)
  assert.equal(response.headers["sec-websocket-accept"], accept)
  assert.equal(response.headers["set-cookie"], undefined)
  const { req, peer } = attempts[0]
  assert.equal(req.url, "/base/v1/responses")
  assert.equal(req.headers.authorization, `Bearer ${upstreamKey}`)
  assert.equal(req.headers.cookie, undefined)
  assert.equal(req.headers["sec-websocket-key"], key)
  for (const previous_response_id of [undefined, "resp_a"]) {
    const turn = frame({ type: "response.create", model: "mock", input: "private prompt", previous_response_id }, true)
    socket.write(turn)
    await expectBytes(peer, turn)
    const done = frame({ type: "response.completed", response: { id: previous_response_id ? "resp_b" : "resp_a" } })
    peer.write(done)
    await expectBytes(socket, done)
  }
  const close = Buffer.from([0x88, 0x80, ...randomBytes(4)])
  socket.write(close)
  await expectBytes(peer, close)
  const ack = Buffer.from([0x88, 0])
  peer.end(ack)
  await expectBytes(socket, ack)
  assert.equal(attempts.length, 1)
  assert.equal(log.length, 1)
  assert.equal(JSON.parse(log[0]).id, response.headers["x-teleproxy-request-id"])
  for (const secret of [clientToken, upstreamKey, "private prompt", "resp_a", "ignored"]) assert.ok(!log[0].includes(secret))
})

test("background compaction reuses the open Responses socket's turn state over HTTP", { timeout: 5000 }, async t => {
  const { mock, connect, attempts, url, log } = await setup(t)
  const state = "x-codex-turn-state"
  const stream = 'data: {"type":"response.output_item.done","item":{"type":"compaction","encrypted_content":"opaque"}}\n\n'
  mock.on("upgrade", (_, peer) => peer.write(handshake.toString().replace("Set-Cookie", `${state}: foreground\r\nSet-Cookie`)))
  let received = ""
  mock.on("request", async (req, res) => {
    for await (const chunk of req) received += chunk
    res.writeHead(200, { "content-type": "text/event-stream", [state]: "background" })
    res.end(stream)
  })
  const { response, socket } = await connect({ [state]: "initial" })
  assert.ok(socket)
  assert.equal(attempts[0].req.headers[state], "initial")
  const turn = response.headers[state]
  assert.equal(turn, "foreground")
  const body = JSON.stringify({ model: "mock", stream: true, input: [{ type: "compaction_trigger" }] })
  const incoming = once(mock, "request")
  const compact = await fetch(url + "/v1/responses", {
    method: "POST", body,
    headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json", [state]: turn },
  })
  const [req] = await incoming
  assert.equal(req.headers[state], turn)
  assert.equal(received, body)
  assert.equal(compact.headers.get(state), "background")
  assert.equal(await compact.text(), stream)
  const done = frame({ type: "response.completed", response: { id: "resp_a" } })
  attempts[0].peer.write(done)
  await expectBytes(socket, done)
  assert.doesNotMatch(log.join(""), /foreground|background|opaque/)
})

test("relays early error frames and closes the upstream when the client cancels", { timeout: 5000 }, async t => {
  const { mock, connect, attempts } = await setup(t, { route: "messages-via-responses", upstreamAuth: "x-api-key" })
  const error = frame({ type: "error", error: { code: "rate_limit_exceeded" } })
  mock.on("upgrade", (_, socket) => socket.write(Buffer.concat([handshake, error])))
  const { socket, head } = await connect({ authorization: "", "x-api-key": clientToken })
  assert.ok(socket && head)
  const { req, peer } = attempts[0]
  assert.equal(req.headers["x-api-key"], upstreamKey)
  assert.equal(req.headers.authorization, undefined)
  await expectBytes(socket, error, head)

  const turn = frame({ type: "response.create", model: "mock", input: "cancel this turn" }, true)
  socket.write(turn)
  await expectBytes(peer, turn)
  const disconnected = once(peer, "end")
  socket.destroy()
  await disconnected
  assert.equal(attempts.length, 1)
})

test("propagates an upstream disconnect mid-turn without replaying the request", { timeout: 5000 }, async t => {
  const { mock, connect, attempts } = await setup(t)
  mock.on("upgrade", (_, peer) => {
    peer.write(handshake)
    peer.once("data", () => peer.end(frame({ type: "response.output_text.delta", delta: "partial" })))
  })
  const { socket } = await connect()
  assert.ok(socket)
  const closed = once(socket, "close")
  socket.write(frame({ type: "response.create", model: "mock", input: "once" }, true))
  await expectBytes(socket, frame({ type: "response.output_text.delta", delta: "partial" }))
  await closed
  assert.equal(attempts.length, 1)
})

test("rejects invalid client handshakes and translated Responses before dialing", { timeout: 5000 }, async t => {
  const { connect, attempts } = await setup(t)
  const cases: Array<[number, Record<string, string>, string?]> = [
    [401, { authorization: "Bearer wrong" }],
    [403, { origin: "https://browser.invalid" }],
    [421, { host: "not-loopback.invalid" }],
    [404, {}, "/v1/messages"],
    [400, { "sec-websocket-key": "invalid" }],
    [400, { "sec-websocket-version": "12" }],
    [400, { upgrade: "other" }],
  ]
  for (const [status, headers, path] of cases) assert.equal((await connect(headers, path)).response.statusCode, status)
  assert.equal(attempts.length, 0)
  const translated = await setup(t, { route: "responses-via-messages" })
  assert.equal((await translated.connect()).response.statusCode, 501)
  assert.equal(translated.attempts.length, 0)
})

test("honors upstream errors and deadlines, refusing redirects and invalid upgrades", { timeout: 5000 }, async t => {
  const { mock, connect, attempts } = await setup(t, { timeoutMs: 300 })
  const cases: Array<[number, string]> = [
    [429, "HTTP/1.1 429 Rate limited\r\nSet-Cookie: private=1\r\n\r\nprivate error"],
    [502, "HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\n\r\n"],
    [502, handshake.toString().replace(accept, "incorrect")],
    [502, ""],
  ]
  for (const [status, message] of cases) {
    mock.once("upgrade", (_, peer) => peer.end(message))
    const { response } = await connect()
    assert.equal(response.statusCode, status)
    assert.equal(response.headers["set-cookie"], undefined)
    assert.equal(response.headers["content-length"], "0")
  }
  assert.equal((await connect()).response.statusCode, 504)
  assert.equal(attempts.length, cases.length + 1)
})

async function rejectedByPool(t: TestContext, timeoutMs: number, reply: string, { delayMs = 0, resetMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "websocket-limit-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "codex-a.json"), JSON.stringify({
    type: "codex", account_id: "acct-a", access_token: "private-a", refresh_token: "refresh-a", expired: new Date(Date.now() + 3600_000).toISOString(),
  }), { mode: 0o600 })
  const pool = new Pool(dir, {}, async () => assert.fail("must not use HTTP"))
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: clientToken, TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  config.timeoutMs = timeoutMs
  const mock = createServer()
  const target = new URL(await listen(t, mock))
  const upstream = pool.upstream.bind(pool)
  pool.upstream = (...args) => ({ ...upstream(...args), target })
  const closed = new Promise<void>(resolve => mock.once("upgrade", (_, peer) => {
    t.after(() => { peer.destroy() })
    if (resetMs) {
      assert.ok(peer instanceof Socket)
      peer.once("close", () => resolve())
      peer.write(reply, () => setTimeout(() => peer.resetAndDestroy(), resetMs))
      return
    }
    // The server side stays half open, so the proxy closing its socket arrives as "end".
    peer.once("end", resolve).resume()
    if (delayMs) setTimeout(() => peer.write(reply), delayMs)
    else peer.write(reply)
  }))
  const url = await listen(t, createTeleproxy(config, () => {}))
  const started = performance.now()
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(`${url}/v1/responses`, { headers: {
      connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13", authorization: `Bearer ${clientToken}`,
    } }).once("response", resolve).once("error", reject).end()
  })
  const ms = performance.now() - started
  response.resume()
  await closed
  return { response, ms, account: pool.accounts[0] }
}

for (const timeoutMs of [3000, 100]) {
  test(`a stalled 429 body keeps its status and cools the account down with a ${timeoutMs} ms deadline`, { timeout: 5000 }, async t => {
    const started = Date.now()
    const { response, ms, account } = await rejectedByPool(t, timeoutMs,
      "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{")
    assert.equal(response.statusCode, 429)
    assert.ok(ms < 1500, `took ${ms} ms`)
    assert.ok(account.blockedUntil >= started + 60_000)
    // The reset time never arrived, so the account gets the short cooldown instead of a quota block.
    assert.equal(account.usageBlockedUntil, undefined)
  })
}

test("client cancellation during a 429 drain preserves the cooldown status", t => {
  // Deliver headers synchronously so cancellation lands before the body finishes.
  let upstream!: ClientRequest
  t.mock.method(Agent.prototype as Agent & { addRequest(req: ClientRequest): void }, "addRequest", (request: ClientRequest) => { upstream = request })
  const client = new Socket()
  const req = new IncomingMessage(client)
  req.headers = { upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": key }
  const statuses: number[] = []
  upgradeResponses(req, client, Buffer.alloc(0), {
    target: new URL("http://localhost"), headers: new Headers(), timeoutMs: 3000, id: "test",
    onLimit() {}, finish(status) { statuses.push(status) },
  })
  const response = new IncomingMessage(new Socket())
  response.statusCode = 429
  response.headers = { "content-type": "application/json" }
  upstream.emit("response", response)
  client.emit("close")
  response.destroy()
  assert.deepEqual(statuses, [429])
  assert.ok(upstream.destroyed)
})

test("a connection reset while draining a 429 still cools the account down", { timeout: 5000 }, async t => {
  const { response, account } = await rejectedByPool(t, 3000,
    "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{", { resetMs: 80 })
  assert.equal(response.statusCode, 429)
  assert.ok(account.blockedUntil > Date.now())
})

test("late 429 headers still trigger cooldown when the handshake deadline interrupts the body", { timeout: 5000 }, async t => {
  const { response, account } = await rejectedByPool(t, 500,
    "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{", { delayMs: 400 })
  assert.equal(response.statusCode, 429)
  assert.ok(account.blockedUntil > Date.now())
})

for (const seconds of [20, 86_400]) {
  test(`a complete 429 body records the exact reset ${seconds} seconds away`, { timeout: 5000 }, async t => {
    const reset = Math.floor(Date.now() / 1000) + seconds
    const body = JSON.stringify({ error: { type: "usage_limit_reached", resets_at: reset } })
    const { response, account } = await rejectedByPool(t, 3000,
      `HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    assert.equal(response.statusCode, 429)
    assert.equal(account.usageBlockedUntil, reset * 1000)
    assert.equal(account.blockedUntil, reset * 1000)
    assert.ok(Math.abs(Number(response.headers["retry-after"]) - seconds) < 5)
  })
}

for (const status of [401, 503]) {
  test(`a ${status} handshake passes through without a quota block`, { timeout: 5000 }, async t => {
    const { response, account } = await rejectedByPool(t, 3000,
      `HTTP/1.1 ${status} Rejected\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`)
    assert.equal(response.statusCode, status)
    assert.equal(account.usageBlockedUntil, undefined)
    assert.equal(account.blockedUntil, 0)
  })
}

test("cancelling while the upgrade is pending closes the provider connection", { timeout: 5000 }, async t => {
  const { mock, connect, attempts, log } = await setup(t)
  const controller = new AbortController()
  const ready = once(mock, "upgrade")
  const aborted = assert.rejects(connect({}, undefined, controller.signal), { name: "AbortError" })
  await ready
  const { peer } = attempts[0]
  const ended = once(peer, "end")
  peer.resume()
  controller.abort()
  await aborted
  await ended
  assert.equal(attempts.length, 1)
  assert.equal(JSON.parse(log[0]).status, 499)
})

test("a split masked turn drains before a pipelined post-deadline turn closes the socket", () => {
  let ended = false
  let closed = false
  const guard = guardTurns(() => ended, () => { closed = true })
  const observe = observeWebSocketTurnState(() => {}, undefined, guard.done)
  const turn = frame({ type: "response.create" }, true)
  guard.stream.write(turn.subarray(0, 1))
  ended = true
  guard.stream.write(Buffer.concat([turn.subarray(1), turn]))
  assert.deepEqual(guard.stream.read(), turn)
  assert.equal(closed, false)
  observe(frame({ type: "response.output_text.delta" }))
  assert.equal(closed, false)
  observe(frame({ type: "response.completed" }))
  assert.equal(closed, true)
})

const wsFrame = (data: Buffer, first = 0x81) => {
  const header = Buffer.from([first, 127, 0, 0, 0, 0, 0, 0, 0, 0])
  header.writeBigUInt64BE(BigInt(data.length), 2)
  return Buffer.concat([header, data])
}
const oversized = (type: string, text = "") => Buffer.from(JSON.stringify({ type, text, item: { type: "error" }, result: "A".repeat(1024 * 1024) }))
const inFragments = (data: Buffer) => Buffer.concat([
  wsFrame(data.subarray(0, 9), 1), Buffer.from([0x89, 0]), wsFrame(data.subarray(9, 1000), 0), wsFrame(data.subarray(1000, -5), 0), wsFrame(data.subarray(-5), 0x80),
])
const slices = (data: Buffer, size: number) => Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size))

test("an event over 1 MiB ends the turn only when its own type is final", () => {
  for (const [type, ends] of [
    ["response.completed", 1], ["response.failed", 1], ["response.incomplete", 1], ["response.cancelled", 1], ["error", 1],
    ["response.output_item.done", 0], ["response.completed_part", 0],
  ] as const) {
    const event = oversized(type, '{"type":"response.completed"}')
    for (const [shape, chunks] of Object.entries({
      whole: [wsFrame(event)],
      chunked: slices(wsFrame(event), 65_521),
      "chunked inside the type": [wsFrame(event).subarray(0, 20), wsFrame(event).subarray(20)],
      fragmented: [inFragments(event)],
      "fragmented and chunked": slices(inFragments(event), 7_919),
    })) {
      let done = 0
      const observe = observeWebSocketTurnState(() => {}, undefined, () => { done++ })
      chunks.slice(0, -1).forEach(observe)
      assert.equal(done, 0, `${type} ${shape}: early`)
      observe(chunks.at(-1)!)
      assert.equal(done, ends, `${type} ${shape}`)
      // The next message is read from its own start.
      observe(frame({ type: "response.completed" }))
      assert.equal(done, ends + 1, `${type} ${shape}: next message`)
    }
  }
})

// Unlike expectBytes, takes what has arrived: asking for more than the socket buffers never returns.
async function expectLarge(socket: Duplex, expected: Buffer) {
  const parts: Buffer[] = []
  for (let size = expected.length; size > 0;) {
    const part: Buffer | null = socket.read(Math.min(size, socket.readableLength) || undefined)
    if (part) { parts.push(part); size -= part.length } else await once(socket, "readable")
  }
  assert.ok(Buffer.concat(parts).equals(expected))
}

for (const [shape, send] of Object.entries({
  whole: (event: Buffer) => [wsFrame(event)],
  chunked: (event: Buffer) => slices(wsFrame(event), 65_521),
  fragmented: (event: Buffer) => [inFragments(event)],
})) {
  test(`an expired connection closes with 1008 after a ${shape} final event over 1 MiB`, { timeout: 5000 }, async t => {
    let ended = false
    const mock = createServer()
    const target = new URL(await listen(t, mock))
    const proxy = createServer().on("upgrade", (req, client, head) => upgradeResponses(req, client, head, {
      target, headers: new Headers(), timeoutMs: 5000, id: "test", finish() {}, ended: () => ended, onTurnState() {},
    }))
    const url = await listen(t, proxy)
    const req = request(url, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": key, "sec-websocket-version": "13" } })
    req.end()
    const [[, peer], [, socket]] = await Promise.all([
      once(mock, "upgrade").then(args => { args[1].write(handshake); return args }), once(req, "upgrade"),
    ]) as [[unknown, Duplex], [unknown, Duplex]]
    t.after(() => { peer.destroy(); socket.destroy() })
    const turn = frame({ type: "response.create" }, true)
    socket.write(turn)
    await expectBytes(peer, turn)
    ended = true

    // A large event in the middle of the turn leaves the connection open, even with a second turn waiting.
    const item = wsFrame(oversized("response.output_item.done", '{"type":"response.completed"}'))
    peer.write(item)
    await expectLarge(socket, item)
    socket.write(turn)
    const chunks = send(oversized("response.completed"))
    for (const chunk of chunks) peer.write(chunk)
    await expectLarge(socket, Buffer.concat(chunks))
    const closing: Buffer[] = []
    for await (const chunk of socket) closing.push(chunk)
    const close = Buffer.concat(closing)
    assert.equal(close[0], 0x88)
    assert.equal(close.readUInt16BE(2), 1008)
  })
}
