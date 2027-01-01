import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { once } from "node:events"
import { createHash } from "node:crypto"
import { subscribe, unsubscribe } from "node:diagnostics_channel"
import { setTimeout as sleep } from "node:timers/promises"
import { gzipSync } from "node:zlib"
import { createServer, request, type Agent, type AgentOptions, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { DatabaseSync } from "node:sqlite"
import { TruncatedStreamError } from "ai-protocols/responses"
import { createTeleproxy, loadConfig } from "../src/server.ts"
import { client, control, manage } from "../src/control.ts"
import { keepAliveFetch, parseRequestBody, Pool, usageError } from "../src/pool.ts"
import { chatReply } from "../src/chat.ts"
import { claudeProfiles } from "../src/claude.ts"
import { closeClaudeRotation } from "../src/claude-rotation.ts"
import { fresh, login } from "../src/accounts.ts"
import { createNodeStreamResponse, observeWebSocketTurnState } from "../src/continuations.ts"
import { setSubscriptionEnd, subscriptionEnds } from "../src/subscriptions.ts"

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "subscriptions-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ["b", "c"]) {
    writeFileSync(join(dir, "codex-" + name + ".json"), JSON.stringify({
      type: "codex", account_id: "acct-" + name, access_token: "private-" + name, refresh_token: "refresh-" + name,
      expired: new Date(Date.now() + 3600000).toISOString(),
    }), { mode: 0o600 })
  }
  return dir
}

const week = (at: number) => ({ rate_limit: {
  primary_window: { used_percent: 0, reset_at: at / 1000, limit_window_seconds: 604800 },
} })

test("Claude subscriptions stay outside the pool and ambient credentials cannot enable API billing", async t => {
  const dir = fixture(t)
  writeFileSync(join(dir, "claude-old.json"), "must never be opened")
  assert.throws(() => login(dir, "claude", "personal"), /Claude Code/)
  const calls: string[] = []
  const pool = new Pool(dir, {
    ANTHROPIC_API_KEY: "ambient", ANTHROPIC_AUTH_TOKEN: "ambient", TELEPROXY_CLAUDE_WARM_MODEL: "ignored",
  }, async url => {
    calls.push(String(url))
    return Response.json(week(Date.now() + 604800000))
  })
  await pool.tick()
  assert.equal(pool.accounts.length, 2)
  assert.ok(calls.every(url => url === "https://chatgpt.com/backend-api/wham/usage"))
  calls.length = 0
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    const reply = await pool.request(path, new URLSearchParams(), new Headers(), Buffer.from("{}"), AbortSignal.timeout(1000))
    assert.equal(reply.status, 403)
    assert.match((await reply.json()).error.message, /^Anthropic API access is disabled\. This endpoint serves Codex only\. For Claude, run `everyplace teleproxy claude`/)
  }
  assert.deepEqual(calls, [])
  assert.throws(() => new Pool(dir, { TELEPROXY_ANTHROPIC_API_KEY: "subscription" }), /Console/)
})

test("Messages and token counting use the explicit Console key once, including on denials and limits", async t => {
  const calls: string[] = []
  const pool = new Pool(fixture(t), { TELEPROXY_ANTHROPIC_API_KEY: "sk-ant-api-fixture" }, async (url, opts) => {
    const headers = new Headers(opts?.headers)
    assert.equal(headers.get("x-api-key"), "sk-ant-api-fixture")
    assert.equal(headers.has("authorization"), false)
    assert.equal(headers.has("anthropic-beta"), false)
    assert.equal(opts?.redirect, "manual")
    calls.push(String(url))
    return new Response(null, { status: calls.length === 1 ? 403 : 429 })
  })
  const headers = new Headers({ authorization: "Bearer client", "x-api-key": "client" })
  const send = (path: string) => pool.request(path, new URLSearchParams(), headers, Buffer.from("{}"), AbortSignal.timeout(1000))
  assert.equal((await send("/v1/messages")).status, 403)
  assert.equal((await send("/v1/messages/count_tokens")).status, 429)
  assert.deepEqual(calls, ["https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/messages/count_tokens"])
})

test("native Codex requests use only the selected account and retry on rate limits", async t => {
  const dir = fixture(t)
  const calls: string[] = []
  const pool = new Pool(dir, {}, async (url, options) => {
    const headers = new Headers(options!.headers)
    const auth = headers.get("authorization")!
    assert.ok(!auth.includes("client"))
    assert.equal(headers.get("cookie"), null)
    assert.equal(String(url), "https://chatgpt.com/backend-api/codex/responses")
    assert.equal(headers.get("chatgpt-account-id"), "acct-" + auth.slice(-1))
    assert.equal(headers.get("session_id"), "session")
    calls.push(auth)
    if (calls.length === 1) return new Response("limited", { status: 429, headers: { "retry-after": "120" } })
    return new Response("ok")
  })
  const second = "another-client".repeat(4)
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir,
    TELEPROXY_CLIENT_TOKEN_HASHES: createHash("sha256").update(second).digest("hex") })
  assert.ok(config.pool)
  config.pool = pool
  const lines: string[] = []
  const server = createTeleproxy(config, line => lines.push(line))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close() })
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port
  const headers = { "x-api-key": config.clientToken, "content-type": "application/json", cookie: "secret", session_id: "session" }
  const send = (path: string) => fetch(base + path, { method: "POST", headers, body: JSON.stringify({ model: "test" }) })
  assert.equal((await send("/auth-files")).status, 404)
  const allowed = (key: string) => fetch(base + "/v1/messages", { method: "POST",
    headers: { authorization: "Bearer " + key, "content-type": "application/json" }, body: "{}" })
  const disabled = await allowed(second)
  assert.equal(disabled.status, 403)
  assert.match((await disabled.json()).error.message, /^Anthropic API access is disabled\. This endpoint serves Codex only\./)
  const refused = await allowed(second + "x")
  assert.equal(refused.status, 401)
  const refusal = (await refused.json()).error.message
  assert.match(refusal, /^invalid client token: the request carried no token or a wrong one\. Send the TELEPROXY_CLIENT_TOKEN/)
  assert.ok(!refusal.includes(second))
  assert.equal(await (await send("/v1/responses")).text(), "ok")
  assert.equal((await send("/v1/messages")).status, 403)
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0], calls[1])
  assert.doesNotMatch(lines.join("").replaceAll('"client":"unknown"', ""), /private|refresh|client|secret/)
})

test("a Codex service that does not answer says so and that a retry is safe", async t => {
  let hang = false
  const pool = new Pool(fixture(t), {}, async (_, init) => {
    if (!hang) throw new TypeError("fetch failed")
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
  })
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: fixture(t), TELEPROXY_TIMEOUT_MS: "200" })
  config.pool = pool
  const server = createTeleproxy(config, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close() })
  const send = async () => {
    const reply = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`, { method: "POST",
      headers: { "x-api-key": config.clientToken, "content-type": "application/json" }, body: JSON.stringify({ model: "test" }) })
    return [reply.status, (await reply.json()).error.message]
  }
  assert.deepEqual(await send(), [502, "upstream unreachable: Teleproxy could not connect to the Codex service (ChatGPT). No reply had started, so retrying is safe."])
  hang = true
  assert.deepEqual(await send(), [504, "upstream timed out: the Codex service (ChatGPT) did not answer within 0.2 s. No reply had started, so retrying is safe."])
})

test("no retry after a broken connection", async t => {
  let calls = 0
  const pool = new Pool(fixture(t), {}, async () => {
    if (++calls === 1) throw new TypeError("disconnected")
    return new Response(null, { status: 429 })
  })
  const send = (body: object) => pool.request("/v1/responses", new URLSearchParams(), new Headers(),
    Buffer.from(JSON.stringify({ model: "test", ...body })), AbortSignal.timeout(5000))
  await assert.rejects(send({}))
  assert.equal(calls, 1)
})

test("permission refusals do not disable otherwise usable accounts", async t => {
  const calls: string[] = []
  const pool = new Pool(fixture(t), {}, async (_, init) => {
    calls.push(new Headers(init?.headers).get("authorization")!)
    return new Response(null, { status: JSON.parse(String(Buffer.from(init?.body as Uint8Array))).model === "restricted" ? 403 : 200 })
  })
  const send = (model: string) => pool.request("/v1/responses", new URLSearchParams(), new Headers({ session_id: "same" }),
    Buffer.from(JSON.stringify({ model })), AbortSignal.timeout(5000))
  assert.equal((await send("restricted")).status, 403)
  assert.equal((await send("restricted")).status, 403)
  assert.equal((await send("supported")).status, 200)
  assert.equal(pool.accounts.some(account => account.needsLogin), false)
  assert.equal(calls.length, 3)
})

test("Responses preserves stream bytes and never sends continuations to another account", async t => {
  const reset = Math.floor(Date.now() / 1000) + 3600
  const dir = fixture(t)
  const calls: Array<[string | null, string | null]> = []
  const event = 'event: response.created\r\ndata: {"type":"response.created","response":{"id":"resp_original"}}\r\n\r\n'
  const pool = new Pool(dir, {}, async (_, init) => {
    const headers = new Headers(init?.headers)
    calls.push([headers.get("authorization"), headers.get("x-codex-turn-state")])
    if (calls.length === 2) return new Response(null, { status: 429 })
    if (calls.length === 3) return Response.json({ error: { type: "usage_limit_reached", resets_at: reset } }, { status: 429 })
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(event.slice(0, -2)))
      controller.enqueue(Buffer.from(event.slice(-2)))
      controller.close()
    } })
    return new Response(stream, { headers: { "content-type": "text/event-stream", "x-codex-turn-state": "original", "set-cookie": "private" } })
  })
  const send = (body: object, turn?: string) => pool.request("/v1/responses", new URLSearchParams(),
    new Headers(turn ? { "x-codex-turn-state": turn } : {}), Buffer.from(JSON.stringify({ model: "test", ...body })), AbortSignal.timeout(5000))
  const first = await send({ prompt_cache_key: "first" })
  assert.equal(first.headers.get("x-codex-turn-state"), "original")
  assert.equal(await first.text(), event)
  const owner = pool.accounts.find(account => "Bearer " + account.credentials.access_token === calls[0][0])!
  const other = pool.accounts.find(account => account !== owner)!
  other.week = { left: 100, renews: Date.now() + 60_000 }
  assert.equal((await send({ prompt_cache_key: "different" }, "original")).status, 429)
  assert.deepEqual(calls, [[calls[0][0], null], [calls[0][0], "original"]])
  assert.equal((await send({ previous_response_id: "resp_original" })).status, 503)
  assert.equal((await send({ previous_response_id: "unknown" })).status, 503)
  assert.equal(calls.length, 2)
  owner.blockedUntil = 0
  const reply = await send({ previous_response_id: "resp_original" })
  assert.equal(reply.status, 429)
  const limit = (await reply.json()).error
  assert.equal(limit.resets_at, undefined)
  assert.match(limit.message, /It is back in/)
  assert.equal(owner.blockedUntil, reset * 1000)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2], [calls[0][0], null])
})

test("WebSocket handshake turn state survives HTTP fallback", { timeout: 5000 }, t => websocketFallback(t, false))
test("WebSocket metadata turn state survives HTTP fallback", { timeout: 5000 }, t => websocketFallback(t, true))

function metadataFrames() {
  const message = Buffer.from(JSON.stringify({ type: "response.metadata", headers: { "X-Codex-Turn-State": ["socket-turn", "ignored"] } }))
  return Buffer.concat([
    Buffer.from([0x01, 7]), message.subarray(0, 7),
    Buffer.from([0x89, 0]),
    Buffer.from([0x80, message.length - 7]), message.subarray(7),
  ])
}

test("the pool rejects unknown frame state, then routes only to its issuing account", async t => {
  const calls: Array<string | null> = []
  const pool = new Pool(fixture(t), {}, async (_, init) => {
    calls.push(new Headers(init?.headers).get("authorization"))
    return new Response("ok")
  })
  const [other, owner] = pool.accounts
  other.week = { left: 100, renews: Date.now() + 60_000 }
  const send = () => pool.request("/v1/responses", new URLSearchParams(), new Headers({ "x-codex-turn-state": "socket-turn" }),
    Buffer.from(JSON.stringify({ model: "test" })), new AbortController().signal)
  assert.equal((await send()).status, 503)
  observeWebSocketTurnState(state => pool.bindTurnState(state, owner))(metadataFrames())
  assert.equal((await send()).status, 200)
  owner.blockedUntil = Date.now() + 60_000
  assert.equal((await send()).status, 503)
  assert.deepEqual(calls, [`Bearer ${owner.credentials.access_token}`])
})

test("a WebSocket session can neither reconnect nor fall back under a different grant", async t => {
  const calls: Array<string | null> = []
  const pool = new Pool(fixture(t), {}, async (_, init) => {
    calls.push(new Headers(init?.headers).get("authorization"))
    return new Response(null, { status: 429 })
  })
  const [other, owner] = pool.accounts
  other.week = { left: 100, renews: Date.now() + 60_000 }
  const headers = new Headers({ session_id: "session" })
  pool.acceptWebSocket(headers, undefined, owner)
  const fallback = () => pool.request("/v1/responses", new URLSearchParams(), headers,
    Buffer.from(JSON.stringify({ model: "test", prompt_cache_key: "different" })), new AbortController().signal)
  assert.equal(await pool.select({}, headers), owner)
  assert.equal((await fallback()).status, 429)
  assert.deepEqual(calls, [`Bearer ${owner.credentials.access_token}`])
  assert.equal(await pool.select({}, headers), undefined)
  assert.equal((await fallback()).status, 503)
  assert.deepEqual(calls, [`Bearer ${owner.credentials.access_token}`])
})

async function websocketFallback(t: TestContext, metadata: boolean) {
  const dir = fixture(t)
  const frames = metadataFrames()
  const calls: Array<string | null | undefined> = []
  const pool = new Pool(dir, {}, async (_, init) => {
    const headers = new Headers(init?.headers)
    const turn = headers.get("x-codex-turn-state")
    if (turn) assert.equal(turn, calls.length === 2 ? "socket-turn" : "http-turn")
    calls.push(headers.get("authorization"))
    if (!turn) return new Response(null, { status: 429 })
    return new Response("ok", { headers: { "x-codex-turn-state": "http-turn", "x-reasoning-included": "true", "set-cookie": "private" } })
  })
  const provider = createServer()
  provider.on("upgrade", (req, socket) => {
    calls.push(req.headers.authorization)
    if (calls.length === 1) return socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
    socket.on("end", () => socket.destroy())
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")
    const handshake = `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n${metadata ? "" : "x-codex-turn-state: socket-turn\r\n"}X-Reasoning-Included: true\r\nSet-Cookie: private\r\n\r\n`
    socket.write(Buffer.concat([Buffer.from(handshake), frames.subarray(0, metadata ? 1 : 0)]), () => {
      if (metadata) socket.write(frames.subarray(1))
    })
  })
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  t.after(() => { provider.close() })
  const upstream = pool.upstream.bind(pool)
  pool.upstream = (...args) => ({ ...upstream(...args), target: new URL(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`) })
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const server = createTeleproxy(config, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close() })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`
  const headers = { "x-api-key": config.clientToken, session_id: "shared-session" }
  const connect = () => new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    request(url, { headers: { ...headers, connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } })
      .once("response", response => { response.resume(); resolve(response) })
      .once("upgrade", (response, socket, head) => {
        t.after(() => { socket.destroy() })
        if (!metadata) { socket.destroy(); return resolve(response) }
        let received = head
        function consume(chunk: Buffer) {
          received = Buffer.concat([received, chunk])
          if (received.length < frames.length) return
          socket.destroy()
          try { assert.deepEqual(received, frames); resolve(response) } catch (error) { reject(error) }
        }
        socket.on("data", consume)
        consume(Buffer.alloc(0))
      })
      .once("error", reject).end()
  })
  assert.equal((await connect()).statusCode, 403)
  assert.equal(pool.accounts.some(account => account.needsLogin), false)
  const upgraded = await connect()
  assert.equal(upgraded.statusCode, 101)
  assert.equal(upgraded.headers["x-codex-turn-state"], metadata ? undefined : "socket-turn")
  assert.equal(upgraded.headers["x-reasoning-included"], "true")
  assert.equal(upgraded.headers["set-cookie"], undefined)
  const other = pool.accounts.find(account => "Bearer " + account.credentials.access_token !== calls[1])!
  other.week = { left: 100, renews: Date.now() + 60_000 }
  const fallback = (turn?: string) => fetch(url, { method: "POST", headers: { "x-api-key": config.clientToken, "content-type": "application/json",
    ...(turn ? { "x-codex-turn-state": turn } : { session_id: headers.session_id }) },
    body: JSON.stringify({ model: "test", prompt_cache_key: "different" }),
  })
  const http = await fallback("socket-turn")
  assert.equal(await http.text(), "ok")
  assert.equal(http.headers.get("set-cookie"), null)
  assert.equal(http.headers.get("x-codex-turn-state"), "http-turn")
  assert.equal(http.headers.get("x-reasoning-included"), "true")
  assert.equal(await (await fallback(http.headers.get("x-codex-turn-state")!)).text(), "ok")
  assert.deepEqual(calls.slice(2), [calls[1], calls[1]])
  assert.equal((await fallback()).status, 429)
  assert.deepEqual(calls.slice(4), [calls[1]])
  assert.equal((await connect()).statusCode, 503)
  assert.equal((await fallback()).status, 503)
  assert.equal((await fallback("socket-turn")).status, 503)
  assert.equal(calls.length, 5)
}

test("an invalid Claude account does not break quota reporting for other accounts", async t => {
  const pool = new Pool(fixture(t), {})
  const claude = join(pool.dir, "claude")
  mkdirSync(claude, { mode: 0o700 })
  mkdirSync(join(claude, "bad"), { mode: 0o755 })
  const valid = join(claude, "valid")
  mkdirSync(valid, { mode: 0o700 })
  writeFileSync(join(valid, "launch.mjs"), "", { mode: 0o700 })
  const status = await manage(pool, "/status", {})
  assert.equal(Array.isArray(status) && status.length, 3)
  const auth = await manage(pool, "/auth-files", {})
  assert.ok("files" in auth && auth.files)
  assert.deepEqual(auth.files.map(file => file.provider), ["codex", "codex", "claude"])
})

test("Claude reports show active account and model cooldowns from the rotation store", async t => {
  const pool = new Pool(fixture(t), {})
  t.after(() => closeClaudeRotation(pool.dir))
  const now = Date.now()
  for (const name of ["blocked", "model"]) {
    const home = join(pool.dir, "claude", name)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(home, "launch.mjs"), "", { mode: 0o700 })
    writeFileSync(join(home, "everyplace-quota.json"), JSON.stringify({
      checked: now, sessionChecked: now, session: { left: 50, renews: now + 3600_000 },
    }), { mode: 0o600 })
  }
  const claude = async () => {
    const status = await manage(pool, "/status", {}) as Array<{ provider: string }>
    const auth = await manage(pool, "/auth-files", {}) as { files: Array<{ localQuota?: object }> }
    const quotas = auth.files.flatMap(file => file.localQuota ? [file.localQuota] : [])
    assert.deepEqual(status.filter(row => row.provider === "claude"), quotas)
    return quotas as Array<{ name: string, state: string, retriesAt?: number, modelCooldowns?: object }>
  }
  assert.deepEqual((await claude()).map(row => row.state), ["ready", "ready"])
  const db = join(pool.dir, "claude-rotation.db")
  assert.equal(existsSync(db), false)

  const [blocked, model] = claudeProfiles(pool.dir).map(profile => profile.registration)
  const store = new DatabaseSync(db)
  store.exec(`CREATE TABLE cooldowns (profile TEXT PRIMARY KEY, cooldown INTEGER, known INTEGER);
    CREATE TABLE model_cooldowns (profile TEXT, model TEXT, cooldown INTEGER, known INTEGER, PRIMARY KEY (profile, model));`)
  const retriesAt = now + 600_000, fable = now + 900_000
  store.prepare("INSERT INTO cooldowns VALUES (?, ?, 1), (?, ?, 1)").run(blocked, retriesAt, model, now - 1)
  store.prepare("INSERT INTO model_cooldowns VALUES (?, 'fable', ?, 1), (?, 'opus', ?, 1)").run(model, fable, model, now - 1)
  store.close()

  const [first, second] = await claude()
  assert.deepEqual([first.name, first.state, first.retriesAt, first.modelCooldowns], ["blocked", "cooldown", retriesAt, undefined])
  assert.deepEqual([second.name, second.state, second.retriesAt, second.modelCooldowns], ["model", "ready", undefined, { fable }])
})

test("a control answer that stops halfway is an error", async t => {
  const dir = fixture(t)
  const server = createServer((_req, res) => { res.write("[", () => res.destroy()) }).listen(join(dir, "control.sock"))
  t.after(() => { server.close() })
  await once(server, "listening")
  await assert.rejects(client(dir, "/status"), { code: "ECONNRESET" })
})

test("the control socket keeps characters whole when they are split between chunks", async t => {
  const label = "café 日本 📱"
  const writeInBytes = async (stream: NodeJS.WritableStream, text: string) => {
    for (const byte of Buffer.from(text)) await new Promise<void>(resolve => stream.write(Buffer.of(byte), () => setImmediate(resolve)))
    stream.end()
  }
  const answering = fixture(t)
  const server = createServer((_req, res) => { void writeInBytes(res, JSON.stringify({ label })) }).listen(join(answering, "control.sock"))
  t.after(() => { server.close() })
  await once(server, "listening")
  assert.deepEqual(JSON.parse(await client(answering, "/status")), { label })

  const dir = fixture(t)
  const pool = new Pool(dir, {})
  const recover = t.mock.method(pool, "recoverCodex", () => true)
  const service = control(pool)
  t.after(() => { service.close() })
  await once(service, "listening")
  const req = request({ socketPath: join(dir, "control.sock"), method: "POST", path: "/recover-codex" })
  const answered = once(req, "response")
  await writeInBytes(req, JSON.stringify({ model: label }))
  const [res] = await answered
  res.resume()
  assert.equal(res.statusCode, 200)
  assert.deepEqual(recover.mock.calls[0].arguments, [{ model: label }])
})

test("login records stay private, control uses opaque handles, logout removes only the chosen account", async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {})
  const service = control(pool)
  await once(service, "listening")
  t.after(() => { service.close() })
  const status = await client(dir, "/status")
  assert.doesNotMatch(status, /private|refresh|acct-|\.json/)
  await assert.rejects(manage(pool, "/api-call", { auth_index: pool.accounts[0].id, operation: "https://example.org" }))
  await assert.rejects(client(dir, "/logout", "../"))
  await client(dir, "/logout", pool.accounts[0].id)
  assert.equal(new Pool(dir, {}).accounts.length, 1)
  chmodSync(pool.accounts[0].path, 0o644)
  assert.throws(() => new Pool(dir, {}), /private/)
})

test("one damaged account file leaves the other accounts working", async t => {
  const dir = fixture(t)
  const log = t.mock.method(console, "error", () => {})
  const pool = new Pool(dir, {})
  const damaged = join(dir, "codex-b.json")
  writeFileSync(damaged, readFileSync(damaged, "utf8").slice(0, 40))
  writeFileSync(join(dir, "codex-d.json"), readFileSync(join(dir, "codex-c.json"), "utf8").replace("acct-c", "acct-d"), { mode: 0o600 })

  // A running pool keeps the sign-in it already holds.
  assert.deepEqual(await manage(pool, "/reload", {}), { added: 1, removed: 0, renewed: 0, damaged: 1 })
  assert.deepEqual(pool.accounts.map(account => [account.credentials.account_id, !!account.needsLogin]), [["acct-b", false], ["acct-c", false], ["acct-d", false]])
  assert.deepEqual(new Pool(dir, {}).accounts.map(account => account.credentials.account_id), ["acct-c", "acct-d"])
  assert.match(log.mock.calls[0].arguments[0], /codex-b\.json: Unreadable subscription record/)
  assert.doesNotMatch(log.mock.calls.map(call => call.arguments[0]).join(), /private-|refresh-/)
})

test("reload retires a pinned owner while its current request finishes", async t => {
  const pool: Pool = new Pool(fixture(t), {}, async () => {
    assert.equal(owner.busy, 1)
    rmSync(owner.path)
    await manage(pool, "/reload", {})
    return new Response("ok")
  })
  const [owner] = pool.accounts
  pool.bindTurnState("turn", owner)
  const headers = new Headers({ "x-codex-turn-state": "turn" })
  const response = await pool.request("/v1/responses", new URLSearchParams(), headers, Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
  assert.equal(await response.text(), "ok")
  assert.equal(owner.busy, 0)
  assert.equal(await pool.select({}, headers), undefined)
})

test("reload protects a new sign-in from a late 401", async t => {
  const pool: Pool = new Pool(fixture(t), {}, async () => {
    owner.needsLogin = true
    writeFileSync(owner.path, JSON.stringify({ ...owner.credentials, access_token: "new", refresh_token: "new-refresh" }))
    await manage(pool, "/reload", {})
    return new Response(null, { status: 401 })
  })
  const [owner] = pool.accounts
  pool.bindTurnState("turn", owner)
  const headers = new Headers({ "x-codex-turn-state": "turn" })
  const response = await pool.request("/v1/responses", new URLSearchParams(), headers, Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
  assert.equal(response.status, 401)
  assert.equal(owner.credentials.access_token, "new")
  assert.equal(await pool.select({}, headers), owner)
})

test("reload ignores a retired grant left on disk after a failed save", async t => {
  const pool = new Pool(fixture(t), {})
  const [owner] = pool.accounts
  owner.savedRefresh = owner.credentials.refresh_token
  owner.credentials = { ...owner.credentials, refresh_token: "rotated" }
  owner.needsLogin = true
  assert.deepEqual(await manage(pool, "/reload", {}), { added: 0, removed: 0, renewed: 0 })
  assert.equal(owner.credentials.refresh_token, "rotated")
  assert.ok(owner.needsLogin)
})

test("reload drops a record whose file is gone and signs an expired one in again from its replaced file", async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {})
  const [gone, renewed] = pool.accounts
  const record = (name: string, token: string) => writeFileSync(join(dir, "codex-" + name + ".json"), JSON.stringify({
    type: "codex", account_id: "acct-" + name, access_token: token, refresh_token: "refresh-" + token,
    expired: new Date(Date.now() + 7200000).toISOString(),
  }), { mode: 0o600 })
  gone.needsLogin = renewed.needsLogin = true
  gone.busy = renewed.busy = 1
  rmSync(gone.path)
  rmSync(renewed.path)
  record("c", "second")
  record("d", "first")
  assert.deepEqual(await manage(pool, "/reload", {}), { added: 1, removed: 1, renewed: 1 })
  // Requests in flight keep their own record. A pinned conversation continues on the renewed one.
  assert.deepEqual([gone.busy, gone.needsLogin, pool.accounts.includes(gone)], [1, true, false])
  assert.equal(pool.accounts[0], renewed)
  assert.deepEqual([renewed.busy, renewed.needsLogin, renewed.credentials.access_token], [1, false, "second"])
  assert.ok(renewed.expiresAt > Date.now() + 3600000)
  assert.equal(pool.accounts[1].credentials.access_token, "first")
  // A signed-in record is the newer copy while its renewal is being saved, so the file never replaces it.
  record("c", "third")
  assert.deepEqual(await manage(pool, "/reload", {}), { added: 0, removed: 0, renewed: 0 })
  assert.equal(renewed.credentials.access_token, "second")
})

test("a 401 before the token's expiry date renews the grant once, and only a refusal asks for a sign-in", async t => {
  const usage = week(Date.now() + 604800000)
  const exp = Math.floor(Date.now() / 1000) + 3600
  const token = `renewed.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`
  const bearer = (init?: RequestInit) => new Headers(init?.headers).get("authorization")
  const expired = () => Response.json({ error: { code: "token_expired" } }, { status: 401 })
  let renewals = 0
  let grant = () => Response.json({ access_token: token, refresh_token: "rotated" })
  let accepted = "Bearer " + token
  const pool = new Pool(fixture(t), { TELEPROXY_CODEX_CLIENT_ID: "test" }, async (url, init) => {
    if (String(url) === "https://auth.openai.com/oauth/token") {
      renewals++
      return grant()
    }
    if (bearer(init) !== accepted) return expired()
    return String(url).endsWith("/usage") ? Response.json(usage) : new Response("ok")
  })
  const [a, b] = pool.accounts
  const send = (owner: typeof a) => {
    pool.bindTurnState(owner.id, owner)
    return pool.request("/v1/responses", new URLSearchParams(), new Headers({ "x-codex-turn-state": owner.id }),
      Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
  }

  // The usage check and a request each recover on the renewed token, with one renewal per subscription.
  assert.deepEqual(await manage(pool, "/api-call", { auth_index: a.id, operation: "usage" }), { status_code: 200, body: usage })
  assert.equal(await (await send(b)).text(), "ok")
  assert.equal(renewals, 2)
  assert.deepEqual([a.needsLogin, b.needsLogin], [undefined, undefined])
  assert.equal(JSON.parse(readFileSync(a.path, "utf8")).refresh_token, "rotated")

  // Two subscriptions with refused tokens and no session to pin them: the one that got the 401 is renewed and answers.
  const pair = new Pool(fixture(t), { TELEPROXY_CODEX_CLIENT_ID: "test" }, async (url, init) => {
    if (String(url) === "https://auth.openai.com/oauth/token") return Response.json({ access_token: token, refresh_token: "rotated" })
    return bearer(init) === accepted ? new Response("ok") : expired()
  })
  const unpinned = () => pair.request("/v1/responses", new URLSearchParams(), new Headers(),
    Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
  assert.deepEqual([await (await unpinned()).text(), await (await unpinned()).text()], ["ok", "ok"])
  assert.deepEqual(pair.accounts.map(account => [account.needsLogin, account.credentials.access_token]), [[undefined, token], [undefined, token]])

  // The renewed token is refused as well: no second renewal, and the subscription asks for a sign-in.
  accepted = "nothing"
  assert.deepEqual(await manage(pool, "/api-call", { auth_index: a.id, operation: "usage" }), { status_code: 401 })
  assert.equal((await send(b)).status, 401)
  assert.equal(renewals, 2)
  assert.deepEqual([a.needsLogin, b.needsLogin], [true, true])

  // A revoked grant fails its renewal, so the subscription asks for a sign-in and the request is not sent again.
  const revoked = new Pool(fixture(t), { TELEPROXY_CODEX_CLIENT_ID: "test" }, async url => {
    if (String(url) !== "https://auth.openai.com/oauth/token") return expired()
    renewals++
    return Response.json({ error: "invalid_grant" }, { status: 400 })
  })
  const [c] = revoked.accounts
  assert.deepEqual(await manage(revoked, "/api-call", { auth_index: c.id, operation: "usage" }), { status_code: 401 })
  assert.equal(renewals, 3)
  assert.ok(c.needsLogin)

  // A pool that may not renew keeps asking for a sign-in at the first 401.
  for (const env of [{}, { TELEPROXY_CODEX_CLIENT_ID: "test", TELEPROXY_POOL_READ_ONLY: "1" }]) {
    const fixed = new Pool(fixture(t), env, async () => expired())
    assert.deepEqual(await manage(fixed, "/api-call", { auth_index: fixed.accounts[0].id, operation: "usage" }), { status_code: 401 })
    assert.ok(fixed.accounts[0].needsLogin)
  }
  grant = () => assert.fail("no renewal expected")
})

test("a late 401 reuses the renewal completed by a concurrent usage check", async t => {
  let renewals = 0
  const pool = new Pool(fixture(t), { TELEPROXY_CODEX_CLIENT_ID: "test" }, async (url, init) => {
    if (String(url) === "https://auth.openai.com/oauth/token") {
      renewals++
      return Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 })
    }
    const usage = String(url).endsWith("/usage")
    if (new Headers(init?.headers).get("authorization") === "Bearer new")
      return usage ? Response.json(week(Date.now() + 604800000)) : new Response("ok")
    if (!usage && !renewals) await manage(pool, "/api-call", { auth_index: owner.id, operation: "usage" })
    return new Response(null, { status: 401 })
  })
  const [owner] = pool.accounts
  pool.bindTurnState(owner.id, owner)
  const response = await pool.request("/v1/responses", new URLSearchParams(), new Headers({ "x-codex-turn-state": owner.id }),
    Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
  assert.equal(renewals, 1)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), "ok")
})

test("concurrent renewal saves a rotated grant with expiry from the access token", async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {})
  const a = pool.accounts[1]
  a.credentials.expired = new Date(0).toISOString()
  let calls = 0
  const exp = Math.floor(Date.now() / 1000) + 3600
  const token = `fixture.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`
  const renew = () => fresh(a, { TELEPROXY_CODEX_CLIENT_ID: "test" }, async url => {
    calls++
    assert.equal(String(url), "https://auth.openai.com/oauth/token")
    return Response.json({ access_token: token, refresh_token: "rotated" })
  })
  await Promise.all([renew(), renew()])
  assert.equal(calls, 1)
  assert.equal(JSON.parse(readFileSync(a.path, "utf8")).refresh_token, "rotated")
  const { credentials } = new Pool(dir, {}).accounts[1]
  assert.equal(credentials.access_token, token)
  assert.equal(credentials.expired, new Date(exp * 1000).toISOString())
})

test("weekly warm-up requires permission and a fresh unused window, and survives restarts", async t => {
  const dir = fixture(t)
  const now = Date.now()
  rmSync(join(dir, "codex-c.json"))
  let renewal = now + 604800000
  let sent = 0
  const env: NodeJS.ProcessEnv = {}
  const http: typeof fetch = async (target, options) => {
    if (String(target).endsWith("/usage")) return Response.json(week(renewal))
    assert.equal(JSON.parse(String(options?.body)).input[0].content, "hey")
    sent++
    return new Response("ok")
  }
  const pool = new Pool(dir, env, http)
  await pool.tick()
  assert.equal(sent, 0)
  env.TELEPROXY_CODEX_WARM_MODEL = "small"
  await new Pool(dir, env, http).tick()
  assert.equal(sent, 1)
  await new Pool(dir, env, http).tick()
  assert.equal(sent, 1)
  renewal += 604800000
  const next = new Pool(dir, env, http)
  await next.tick()
  assert.equal(sent, 1)
  const a = next.accounts[0]
  a.checked = now + 604800000
  await next.warm(a, a.checked)
  assert.equal(sent, 2)
})

test("permission denial is surfaced once, never replayed to another account", async t => {
  let calls = 0
  const pool = new Pool(fixture(t), {}, async () => {
    calls++
    return new Response(null, { status: 403 })
  })
  const response = await pool.request("/v1/responses", new URLSearchParams(), new Headers(),
    Buffer.from('{"model":"test"}'), AbortSignal.timeout(1000))
  assert.equal(response.status, 403)
  assert.equal(calls, 1)
})

test("text chat compatibility maps a configured alias, effort, limit and the final SSE message", async t => {
  let calls = 0
  const pool = new Pool(fixture(t), { TELEPROXY_PULLFROG_MODEL: "configured" }, async (url, opts) => {
    calls++
    assert.ok(String(url).endsWith("/responses"))
    const payload = await new Response(opts!.body).json()
    assert.equal(payload.model, "configured")
    assert.equal(payload.max_output_tokens, 32)
    assert.equal(payload.reasoning.effort, "medium")
    const event = { type: "response.completed", response: {
      id: "res", model: "configured", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
    } }
    return new Response("event: response.completed\ndata: " + JSON.stringify(event) + "\n\n")
  })
  const send = (stream: boolean) => pool.request("/v1/chat/completions", new URLSearchParams(), new Headers(),
    Buffer.from(JSON.stringify({ model: "pullfrog(medium)", reasoning_effort: "low", messages: [{ role: "user", content: "ok" }], max_tokens: 32, stream })), AbortSignal.timeout(1000))
  assert.equal((await (await send(false)).json()).choices[0].message.content, "ok")
  const invalid = await pool.request("/v1/chat/completions", new URLSearchParams(), new Headers(),
    Buffer.from(JSON.stringify({ model: "pullfrog", messages: [{ role: "user", content: "ok" }], logprobs: true })), AbortSignal.timeout(1000))
  assert.equal(invalid.status, 400)
  assert.equal(calls, 1)
})

test("a refused chat request names what was refused and never repeats content", async () => {
  const refused = async (body: object, alias?: string) => {
    const res = parseRequestBody(Buffer.from(JSON.stringify({ model: "demo", messages: [{ role: "user", content: "ok" }], ...body })), true, alias)
    assert.ok(res instanceof Response)
    assert.equal(res.status, 400)
    return (await res.json()).error.message
  }
  const image = [{ role: "user", content: [{ type: "text", text: "private words" }, { type: "image_url", image_url: { url: "data:private" } }] }]
  assert.equal(await refused({ messages: image }),
    'Unsupported chat request: message 1 has content of type "image_url", and only text is accepted. Chat Completions accepts only text messages, function tools and tool results.')
  assert.match(await refused({ logprobs: true }), /: the option "logprobs" is not supported\. /)
  assert.match(await refused({ "private words": 1 }), /: the option an unnamed value is not supported\. /)
  assert.match(await refused({ model: "pullfrog" }), /: the pullfrog alias needs TELEPROXY_PULLFROG_MODEL\. /)
  assert.match(await refused({ model: "not a model" }), /: Teleproxy cannot resolve the model\. /)
  assert.match(await refused({ messages: [{ role: "user", content: "ok" }, { role: "user", content: "ok", name: "ana" }] }), /: message 2 has the field "name", which is not supported\. /)
  assert.ok(!(parseRequestBody(Buffer.from(JSON.stringify({ model: "pullfrog", messages: image.map(m => ({ ...m, content: "ok" })) })), true, "demo") instanceof Response))
})

test("native pool chat ignores unsupported sampling options", async t => {
  const pool = new Pool(fixture(t), {}, async (url, opts) => {
    assert.ok(String(url).endsWith("/responses"))
    const payload = await new Response(opts!.body).json()
    for (const field of ["temperature", "top_p"]) {
      if (Object.hasOwn(payload, field)) return Response.json({ error: `Unsupported parameter: ${field}` }, { status: 400 })
    }
    const response = { id: "res", created_at: 20, model: "test" }
    const events = [
      { type: "response.created", response },
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { ...response, output: [
        { type: "message", content: [{ type: "output_text", text: "ok" }] },
      ] } },
    ]
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""))
  })
  for (const stream of [false, true]) {
    for (const [field, value] of [["temperature", 0], ["top_p", 0.5]] as const) {
      const body = { model: "test", messages: [{ role: "user", content: "hi" }], stream, [field]: value }
      const response = await pool.request("/v1/chat/completions", new URLSearchParams(), new Headers(),
        Buffer.from(JSON.stringify(body)), AbortSignal.timeout(1000))
      assert.equal(response.status, 200, `${field}, stream=${stream}`)
      if (stream) {
        const reply = await response.text()
        assert.match(reply, /"content":"ok"/)
        assert.match(reply, /data: \[DONE\]/)
      } else assert.equal((await response.json()).choices[0].message.content, "ok")
    }
  }
})

for (const status of [401, 429]) {
  test(`an optional credit lookup returning ${status} leaves Codex usage available`, async t => {
    let lookups = 0
    const usage = week(Date.now() + 604800000)
    const pool = new Pool(fixture(t), {}, async url => {
      if (String(url).endsWith("/usage")) return Response.json(usage)
      lookups++
      return new Response(null, { status, headers: { "retry-after": "120" } })
    })
    const a = pool.accounts[0]
    const credits = () => pool.quota(a, "rate-limit-reset-credits")
    assert.deepEqual(await pool.quota(a), usage)
    await assert.rejects(credits(), /Quota unavailable/)
    assert.ok(!a.needsLogin)
    assert.deepEqual(await pool.quota(a), usage)
    if (status === 429) {
      await assert.rejects(credits(), /cooling down/)
      await assert.rejects(pool.quota(pool.accounts[1], "rate-limit-reset-credits"), /Quota unavailable/)
      assert.equal(lookups, 2)
    }
  })
}

test("read-only trials cannot mutate subscriptions, renew, spend a credit or send a ping", async t => {
  const dir = fixture(t)
  let calls = 0
  const pool = new Pool(dir, {
    TELEPROXY_POOL_READ_ONLY: "1", TELEPROXY_ALLOW_RESETS: "1", TELEPROXY_CODEX_WARM_MODEL: "small",
    TELEPROXY_CODEX_CLIENT_ID: "test",
  }, async () => { calls++; return Response.json({}) })
  const a = pool.accounts[1]
  const input = { auth_index: a.id, operation: "rate-limit-reset-credits/consume", requestId: crypto.randomUUID() }
  await assert.rejects(manage(pool, "/logout", input))
  assert.equal((await manage(pool, "/api-call", input) as { status_code: number }).status_code, 503)
  const first = pool.accounts[0]
  first.week = { renews: Date.now() + 1000000, left: 100 }
  first.checked = Date.now()
  await pool.warm(first, Date.now())
  a.credentials.expired = new Date(0).toISOString()
  await assert.rejects(fresh(a, pool.env, pool.http))
  assert.equal(calls, 0)
})

test("weekly pings honor UTC hours, suppress real activity and ignore shifting reset timestamps", async t => {
  const dir = fixture(t)
  const start = Date.UTC(2030, 0, 1, 15)
  const hour = 3600000
  let sent = 0
  const pool = new Pool(dir, { TELEPROXY_CODEX_WARM_MODEL: "small", TELEPROXY_WARM_HOURS_UTC: "8,16,17" }, async () => {
    sent++
    return new Response("ok")
  })
  const a = pool.accounts[0]
  a.week = { renews: start + 168 * hour, left: 100 }
  a.checked = start
  await pool.warm(a, start)
  assert.equal(sent, 0)
  a.lastUsed = a.checked = start + hour
  await pool.warm(a, a.checked)
  assert.equal(sent, 0)
  a.checked++
  a.lastUsed = 0
  await pool.warm(a, a.checked)
  assert.equal(sent, 1)
  a.week.renews = start + 169 * hour
  a.checked += hour
  await pool.warm(a, a.checked)
  assert.equal(sent, 1)
  assert.throws(() => new Pool(dir, { TELEPROXY_WARM_HOURS_UTC: "24" }))
})

test("only explicit server opt-in allows a provider reset and only confirmation clears limits", async t => {
  let count = 0
  const pool = new Pool(fixture(t), { TELEPROXY_ALLOW_RESETS: "1" }, async (url, opts) => {
    assert.equal(String(url), "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume")
    assert.equal(opts!.method, "POST")
    return Response.json({ outcome: ++count === 1 ? "no_credit" : "reset" })
  })
  assert.equal((await manage(pool, "/auth-files", {}) as { resetsEnabled: boolean }).resetsEnabled, true)
  const readonly = new Pool(pool.dir, { TELEPROXY_ALLOW_RESETS: "1", TELEPROXY_POOL_READ_ONLY: "1" })
  assert.equal((await manage(readonly, "/auth-files", {}) as { resetsEnabled: boolean }).resetsEnabled, false)
  const a = pool.accounts[1]
  a.blockedUntil = Date.now() + 100000
  const redeem = () => manage(pool, "/api-call", {
    auth_index: a.id, operation: "rate-limit-reset-credits/consume", requestId: crypto.randomUUID(),
  })
  await redeem()
  assert.ok(a.blockedUntil > Date.now())
  await redeem()
  assert.equal(a.blockedUntil, 0)
  assert.equal(count, 2)
})

test("plain model lists use the installed client version and versioned catalogs stay intact", async t => {
  const pool = new Pool(fixture(t), { TELEPROXY_CODEX_CATALOG_VERSION: "1.2.3", TELEPROXY_PULLFROG_MODEL: "demo" },
    async url => Response.json({ models: [{ slug: "demo" }], version: new URL(String(url)).searchParams.get("client_version") }))
  const list = (query: string) => pool.request("/v1/models", new URLSearchParams(query), new Headers(), undefined, AbortSignal.timeout(1000))
  const plain = await (await list("")).json()
  assert.equal(plain.object, "list")
  assert.deepEqual(plain.data.map((m: { id: string }) => m.id), ["demo", "pullfrog"])
  assert.equal((await (await list("client_version=2.0.0")).json()).version, "2.0.0")
})

test("streamed function calls keep their IDs through a tool result and a follow-up", async t => {
  const response = { id: "resp", created_at: 20, model: "demo" }
  const item = { type: "function_call", call_id: "call_1", name: "lookup", arguments: "" }
  let turn = 0
  const pool = new Pool(fixture(t), { TELEPROXY_PULLFROG_MODEL: "demo" }, async (_, options) => {
    const body = await new Response(options!.body).json()
    assert.equal(body.tools[0].name, "lookup")
    assert.equal(body.reasoning.effort, "high")
    const events: object[] = [{ type: "response.created", response }]
    if (turn++ === 0) {
      events.push({ type: "response.output_item.added", output_index: 2, item },
        { type: "response.function_call_arguments.delta", output_index: 2, delta: "{}" },
        { type: "response.completed", response: { ...response, output: [item], usage: { total_tokens: 18 } } })
    } else {
      assert.deepEqual(body.input.slice(-2), [{ ...item, arguments: "{}" }, { type: "function_call_output", call_id: "call_1", output: "42" }])
      events.push({ type: "response.output_text.delta", delta: "42" }, { type: "response.completed", response: { ...response, output: [] } })
    }
    return new Response(events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""))
  })
  const send = async (messages: object[]) => {
    const result = await pool.request("/v1/chat/completions", new URLSearchParams(), new Headers(),
      Buffer.from(JSON.stringify({ model: "pullfrog(high)", stream: true, stream_options: { include_usage: true }, messages,
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }] })), AbortSignal.timeout(1000))
    assert.equal(result.headers.get("content-type"), "text/event-stream")
    const body = await result.text()
    assert.ok(body.endsWith("data: [DONE]\n\n"))
    return body.trim().split("\n\n").slice(0, -1).map(line => JSON.parse(line.slice(6)))
  }
  const user = { role: "user", content: [{ type: "text", text: "query" }] }
  const first = await send([user])
  const call = first[1].choices[0].delta.tool_calls[0]
  assert.equal(call.index, 0)
  assert.equal(first[3].choices[0].finish_reason, "tool_calls")
  assert.equal(first[4].usage.total_tokens, 18)
  call.function.arguments += first[2].choices[0].delta.tool_calls[0].function.arguments
  const next = await send([user, { role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: "42" }])
  assert.equal(next[1].choices[0].delta.content, "42")
  assert.equal(next[2].choices[0].finish_reason, "stop")
})

test("the private socket rotates only a recently limited session, without replay or moving its turn state", async t => {
  const model = "gpt-6.3-astra"
  const headers = new Headers({ session_id: "native-id" })
  const data = 'data: {"type":"response.created","response":{"id":"original"}}\n\ndata: {"type":"response.failed","response":{"error":{"code":"usage_limit_reached"}}}\n\n'
  let calls = 0
  const pool = new Pool(fixture(t), {}, async () => {
    calls++
    return new Response(data, { headers: { "content-type": "text/event-stream" } })
  })
  const [owner, other] = pool.accounts
  pool.acceptWebSocket(headers, "turn", owner)
  const reply = await pool.request("/v1/responses", new URLSearchParams(), headers,
    Buffer.from(JSON.stringify({ model })), AbortSignal.timeout(1000))
  assert.equal(await reply.text(), data)
  assert.equal(await pool.select({}, headers), undefined)
  const server = control(pool)
  t.after(() => { server.close() })
  await once(server, "listening")
  const recover = (sessionId = "native-id", failedAt = new Date().toISOString()) =>
    client(pool.dir, "/recover-codex", { sessionId, failedAt, model }).then(body => JSON.parse(body).ready)
  assert.equal(await recover(), false)
  other.week = { left: 100, renews: Date.now() + 60_000 }
  other.checked = Date.now()
  const expires = other.credentials.expired
  other.credentials.expired = new Date(0).toISOString()
  assert.equal(await recover(), false)
  other.credentials.expired = expires
  assert.equal(await recover("other-id"), false)
  assert.equal(await recover("native-id", new Date(0).toISOString()), false)
  assert.equal(await recover("native-id", "invalid"), false)
  assert.equal(await recover(), true)
  assert.equal(await recover(), false)
  assert.equal(await pool.select({}, headers), other)
  assert.equal(await pool.select({ previous_response_id: "original" }, headers), undefined)
  assert.equal(await pool.select({}, new Headers({ "x-codex-turn-state": "turn" })), undefined)
  owner.blockedUntil = 0
  assert.equal(await pool.select({ previous_response_id: "original" }, headers), owner)
  assert.equal(calls, 1)
})

test("HTTP failover preserves the account reset without authorizing recovery for the successful session", async t => {
  const reset = Math.floor(Date.now() / 1000) + 3600
  const error = { type: "usage_limit_reached", resets_at: reset }
  const calls: Array<string | null> = []
  const pool = new Pool(fixture(t), {}, async (_, options) => {
    calls.push(new Headers(options!.headers).get("chatgpt-account-id"))
    return calls.length === 1 ? Response.json({ error }, { status: 429 }) : new Response("ok")
  })
  const [owner, other] = pool.accounts
  for (const account of pool.accounts) {
    account.checked = Date.now()
    account.week = { left: account === owner ? 100 : 50, renews: reset * 1000 }
  }
  pool.acceptWebSocket(new Headers({ "thread-id": "sibling" }), undefined, owner)
  const model = "test"
  const post = (sessionId: string) => pool.request("/v1/responses", new URLSearchParams(),
    new Headers({ "thread-id": sessionId }), Buffer.from(JSON.stringify({ model })), AbortSignal.timeout(1000))
  assert.equal(await (await post("fresh")).text(), "ok")
  const recover = (sessionId: string) => pool.recoverCodex({ sessionId, failedAt: new Date().toISOString(), model })
  assert.deepEqual(calls, [owner.credentials.account_id, other.credentials.account_id])
  assert.equal(recover("fresh"), false)
  const sibling = await post("sibling")
  assert.equal(sibling.status, 429)
  assert.equal((await sibling.json()).error.resets_at, undefined)
  assert.equal(owner.blockedUntil, reset * 1000)
  assert.equal(recover("sibling"), true)
  assert.equal(await pool.select({}, new Headers({ "thread-id": "sibling" })), other)
})

test("HTTP continuation limits require an explicit subscription error", async t => {
  const pool = new Pool(fixture(t), {}, async () => Response.json({ error: { type: code } }, { status: 429 }))
  const [owner, other] = pool.accounts
  other.checked = Date.now()
  other.session = { left: 100, renews: Date.now() + 60_000 }
  const headers = new Headers({ "session-id": "native-id", "x-codex-turn-state": "turn" })
  pool.bindTurnState("turn", owner)
  const model = "gpt-6.3-astra"
  let code: string
  for (code of ["rate_limit_exceeded", "usage_limit_reached"]) {
    owner.blockedUntil = 0
    const reply = await pool.request("/v1/responses", new URLSearchParams(), headers,
      Buffer.from(JSON.stringify({ model })), AbortSignal.timeout(1000))
    assert.equal(reply.status, 429)
    assert.deepEqual(await reply.json(), { error: { type: code } })
    assert.deepEqual(await manage(pool, "/recover-codex", {
      sessionId: "native-id", model, failedAt: new Date().toISOString(),
    }), { ready: code === "usage_limit_reached" })
  }
})

test("the native listener observes quota in WebSocket handshakes and first frames", { timeout: 5000 }, async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {})
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const provider = createServer()
  const proxy = createTeleproxy(config, () => {})
  const listen = async (server: typeof provider) => {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => { server.close() })
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`)
  }
  const target = await listen(provider)
  const url = await listen(proxy)
  const upstream = pool.upstream.bind(pool)
  pool.upstream = (...args) => ({ ...upstream(...args), target })
  const error = { type: "usage_limit_reached", resets_in_seconds: 3600 }
  const payload = Buffer.from(JSON.stringify({ type: "error", status: 429, error }))
  const frame = Buffer.concat([Buffer.from([129, payload.length]), payload])
  provider.on("upgrade", (req, socket) => {
    if (req.headers["thread-id"] === "handshake") {
      const body = JSON.stringify({ error })
      return socket.end(`HTTP/1.1 429 Rate limited\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    }
    socket.end(Buffer.concat([Buffer.from("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n"), frame]))
  })
  for (const sessionId of ["handshake", "frame"]) {
    const [owner, other] = pool.accounts
    owner.blockedUntil = 0
    other.checked = Date.now()
    other.week = { left: 50, renews: Date.now() + 60_000 }
    pool.acceptWebSocket(new Headers({ session_id: sessionId }), undefined, owner)
    const result = await new Promise<number | Buffer>((resolve, reject) => {
      request(url, { headers: { "x-api-key": config.clientToken, "thread-id": sessionId, "session-id": sessionId, connection: "Upgrade",
        upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } })
        .once("response", response => { response.resume(); resolve(response.statusCode!) })
        .once("upgrade", (_, socket, head) => {
          const chunks = [head]
          socket.on("data", chunk => chunks.push(chunk))
          socket.once("end", () => { socket.destroy(); resolve(Buffer.concat(chunks)) })
        }).once("error", reject).end()
    })
    assert.deepEqual(result, sessionId === "frame" ? frame : 429)
    assert.ok(owner.blockedUntil > Date.now() + 3500_000)
    assert.equal(pool.recoverCodex({ sessionId, failedAt: new Date().toISOString(), model: "test" }), true)
  }
})

test("Codex requests and WebSockets reach the provider with the headers Codex sent", { timeout: 5000 }, async t => {
  const sent = {
    originator: "codex_exec", "user-agent": "codex_exec/0.177.4", "session-id": "thread-a", "thread-id": "thread-a",
    "x-client-request-id": "thread-a", "x-codex-window-id": "thread-a:0", "x-codex-beta-features": "remote_compaction_v2",
    "x-codex-exclude": "tools,usage.attribution", "x-openai-internal-codex-responses-lite": "true",
  }
  const received: Headers[] = []
  const dir = fixture(t)
  const pool = new Pool(dir, {}, async (_, init) => {
    received.push(new Headers(init?.headers))
    return Response.json({ id: "resp_1" })
  })
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const provider = createServer()
  const proxy = createTeleproxy(config, () => {})
  for (const server of [provider, proxy]) {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => { server.close() })
  }
  const url = (server: typeof provider) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`
  const upstream = pool.upstream.bind(pool)
  provider.on("upgrade", (req, socket) => {
    received.push(new Headers(req.headers as Record<string, string>))
    socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
  })
  const token = { "x-api-key": config.clientToken, cookie: "local=1" }
  const post = (headers: Record<string, string>) => fetch(url(proxy), {
    method: "POST", headers: { ...token, ...headers, "content-type": "application/json" }, body: JSON.stringify({ model: "test", input: [] }),
  }).then(response => response.text())

  await post(sent)
  pool.upstream = (...args) => ({ ...upstream(...args), target: new URL(url(provider)) })
  await new Promise<void>((resolve, reject) => {
    request(url(proxy), { headers: { ...token, ...sent, connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } })
      .once("response", response => { response.resume(); resolve() }).once("error", reject).end()
  })
  assert.equal(received.length, 2)
  for (const headers of received) {
    for (const [name, value] of Object.entries(sent)) assert.equal(headers.get(name), value, name)
    assert.equal(headers.get("cookie"), null)
    assert.equal(headers.get("x-api-key"), null)
  }

  pool.upstream = upstream
  await post({ "user-agent": "other-client" })
  assert.notEqual(received[2].get("user-agent"), "other-client")
})

test("a WebSocket upgrade gets 429 with Retry-After when every subscription is out of quota", { timeout: 5000 }, async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {}, async () => assert.fail("must not reach the provider"))
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const proxy = createTeleproxy(config, () => {})
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  t.after(() => { proxy.close() })
  const url = new URL(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/responses`)
  const upgrade = (headers = {}) => new Promise<{ status: number, retry?: string, body: string }>((resolve, reject) => {
    request(url, { headers: { ...headers, "x-api-key": config.clientToken, connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } })
      .once("response", response => {
        const chunks: Buffer[] = []
        response.on("data", chunk => chunks.push(chunk))
        response.once("end", () => resolve({ status: response.statusCode!, retry: response.headers["retry-after"], body: Buffer.concat(chunks).toString() }))
      })
      .once("upgrade", () => reject(new Error("must not upgrade"))).once("error", reject).end()
  })
  const now = Date.now()
  const [first, second] = pool.accounts
  first.week = { left: 0, renews: now + 5 * 86400_000 }
  second.week = { left: 0, renews: now + 3 * 86400_000 }
  const limited = await upgrade()
  assert.equal(limited.status, 429)
  assert.equal(JSON.parse(limited.body).error.resets_at, Math.floor((now + 3 * 86400_000) / 1000))
  assert.match(JSON.parse(limited.body).error.message, /^Every Codex subscription is out of quota\. The first one is back in (3 d 0 h|2 d 23 h) \(.+\)\.$/)
  assert.ok(Math.abs(Number(limited.retry) - 3 * 86400) < 5)
  second.needsLogin = true
  assert.equal((await upgrade()).status, 503)
  pool.acceptWebSocket(new Headers(), "retired", first)
  first.credentials.cancelledSubscriptionEndsAt = new Date(now).toISOString()
  const retired = await upgrade({ "x-codex-turn-state": "retired" })
  assert.equal(retired.status, 503)
  assert.equal(retired.retry, undefined)
  assert.match(JSON.parse(retired.body).error.message, /subscription has ended. Start a new conversation/)
})

test("other sessions pinned to a depleted subscription also get an actionable quota failure", async t => {
  const pool = new Pool(fixture(t), {}, async () => assert.fail("must not send a blocked continuation"))
  const model = "gpt-6.3-astra"
  const [owner, other] = pool.accounts
  const headers = new Headers({ "thread-id": "sibling" })
  pool.acceptWebSocket(headers, "sibling-turn", owner)
  const reset = Date.now() + 3600_000
  pool.usageLimit(new Headers({ "thread-id": "first" }), owner, reset)
  const post = () => pool.request("/v1/responses", new URLSearchParams(), headers, Buffer.from(JSON.stringify({ model })), AbortSignal.timeout(1000))
  headers.set("x-codex-turn-state", "unknown")
  assert.equal((await post()).status, 503)
  headers.set("x-codex-turn-state", "sibling-turn")
  const reply = await post()
  assert.equal(reply.status, 429)
  const limit = (await reply.json()).error
  assert.equal(limit.type, "usage_limit_reached")
  assert.equal(limit.resets_at, undefined)
  assert.match(limit.message, /^This conversation is pinned to a Codex subscription that is out of quota\. It is back in 1 h 0 min \(.+\)\. A new conversation can use another subscription\.$/)
  other.checked = Date.now()
  other.week = { left: 100, renews: reset }
  assert.equal(pool.recoverCodex({ sessionId: "sibling", failedAt: new Date().toISOString(), model }), true)
  assert.equal(await pool.select({}, headers), undefined)
  headers.delete("x-codex-turn-state")
  assert.equal(await pool.select({}, headers), other)
})

test("a fresh zero quota reading protects pinned sessions before a request fails", async t => {
  const pool = new Pool(fixture(t), {})
  const [owner] = pool.accounts
  const headers = new Headers({ "thread-id": "pinned" })
  pool.acceptWebSocket(headers, undefined, owner)
  owner.checked = Date.now()
  owner.week = { left: 0, renews: Date.now() + 3600_000 }
  assert.equal(pool.pinnedLimit({}, headers), owner.week.renews)
})

test("a pinned subscription with both windows spent is back when the later one renews", async t => {
  const pool = new Pool(fixture(t), {})
  const [owner] = pool.accounts
  const headers = new Headers({ "thread-id": "pinned" })
  pool.acceptWebSocket(headers, undefined, owner)
  owner.checked = Date.now()
  owner.session = { left: 0, renews: Date.now() + 3600_000 }
  owner.week = { left: 0, renews: Date.now() + 7200_000 }
  assert.equal(pool.pinnedLimit({}, headers), owner.week.renews)
})

test("a usage limit only offers another subscription when one has quota", async t => {
  const until = Date.now() + 3600_000
  const back = /back in (59 min|1 h 0 min)/
  const all = usageError(until).error
  assert.match(all.message, /^Every Codex subscription is out of quota\. The first one is back in (59 min|1 h 0 min) \(.+\)\.$/)
  assert.doesNotMatch(all.message, /pinned|another/)
  assert.equal(all.resets_at, Math.floor(until / 1000))
  const pool = new Pool(fixture(t), {})
  const [owner, other] = pool.accounts
  pool.usageLimit(undefined, owner, until)
  const open = pool.pinnedUsageError(until).error
  assert.equal(open.type, "usage_limit_reached")
  assert.equal("resets_at" in open, false)
  assert.match(open.message, back)
  assert.match(open.message, /^This conversation is pinned to a Codex subscription that is out of quota\..+A new conversation can use another subscription\.$/)
  other.needsLogin = true
  const closed = pool.pinnedUsageError(until).error
  assert.equal(closed.resets_at, Math.floor(until / 1000))
  assert.match(closed.message, /pinned.+No other Codex subscription has quota right now either\.$/)
  other.needsLogin = false
  other.week = { left: 0, renews: until }
  assert.match(pool.pinnedUsageError(until).error.message, /No other Codex subscription has quota right now either\.$/)
})

test("a WebSocket upgrade refused for a pinned depleted subscription carries the pinned wording", async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {}, async () => assert.fail("must not reach the provider"))
  const [owner, other] = pool.accounts
  pool.acceptWebSocket(new Headers({ session_id: "pinned" }), undefined, owner)
  pool.usageLimit(undefined, owner, Date.now() + 3600_000)
  other.needsLogin = true
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const server = createTeleproxy(config, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close() })
  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    request(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`, { headers: {
      "x-api-key": config.clientToken, session_id: "pinned", connection: "Upgrade", upgrade: "websocket",
      "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } })
      .once("response", resolve).once("error", reject).end()
  })
  assert.equal(response.statusCode, 429)
  let body = ""
  for await (const chunk of response) body += chunk
  const error = JSON.parse(body).error
  assert.equal(error.type, "usage_limit_reached")
  assert.match(error.message, /^This conversation is pinned .+No other Codex subscription has quota right now either\.$/)
})

test("Pool.tick polls Codex accounts concurrently up to 4 and isolates per-account errors", async t => {
  const dir = mkdtempSync(join(tmpdir(), "subscriptions-parallel-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(dir, `codex-a${i}.json`), JSON.stringify({
      type: "codex", account_id: `acct-${i}`, access_token: `tok-${i}`, refresh_token: `ref-${i}`,
      expired: new Date(Date.now() + 3600_000).toISOString(),
    }), { mode: 0o600 })
  }
  let inFlight = 0
  let maxInFlight = 0
  let releaseBatch!: () => void
  const batchReady = new Promise<void>(resolve => { releaseBatch = resolve })
  const pool = new Pool(dir, {}, async (_url, init) => {
    const id = new Headers(init?.headers).get("chatgpt-account-id")
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    if (maxInFlight === 4) releaseBatch()
    await batchReady
    try {
      if (id === "acct-1") throw new Error("transient outage")
      return Response.json(week(Date.now() + 604800_000))
    } finally {
      inFlight--
    }
  })
  await pool.tick()
  assert.equal(maxInFlight, 4)
  assert.equal(pool.accounts.filter(a => a.checked).length, 5)
  const failed = pool.accounts.find(a => a.credentials.account_id === "acct-1")!
  assert.equal(failed.checked, undefined)
  assert.ok((failed.checkAfter ?? 0) > Date.now())
})

test("Pool.tick uses a depleted subscription again once the provider gives its quota back early", async t => {
  const reset = Date.now() + 5 * 86400_000
  let used = 100
  const pool = new Pool(fixture(t), {}, async url => String(url).endsWith("/usage")
    ? Response.json({ rate_limit: { primary_window: { used_percent: used, reset_at: Math.floor(reset / 1000), limit_window_seconds: 604800 } } })
    : new Response("ok"))
  pool.accounts.length = 1
  const [account] = pool.accounts
  const send = async () => (await pool.request("/v1/responses", new URLSearchParams(), new Headers(),
    Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))).status
  pool.usageLimit(undefined, account, reset)
  await pool.tick()
  assert.equal(account.blockedUntil, reset)
  assert.equal(await send(), 429)

  used = 0
  account.checked = undefined
  await pool.tick()
  assert.equal(account.blockedUntil, 0)
  assert.equal(await send(), 200)
})

test("an account whose usage shows quota while it refuses requests is not tried again after each reading", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const reset = Date.now() + 5 * 86400_000
  let refused = 0
  const pool = new Pool(fixture(t), {}, async url => {
    if (String(url).endsWith("/usage")) return Response.json({ rate_limit: {
      primary_window: { used_percent: 20, reset_at: Date.now() / 1000 + 3600, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 50, reset_at: Date.now() / 1000 + 86400, limit_window_seconds: 604800 },
    } })
    refused++
    return Response.json({ error: { type: "usage_limit_reached", resets_at: Math.floor(reset / 1000) } }, { status: 429 })
  })
  pool.accounts.length = 1
  const [account] = pool.accounts
  for (let minute = 0; minute < 60; minute += 5) {
    // The report reads usage every 5 minutes, the pool every 15.
    await pool.tick()
    await pool.quota(account)
    const reply = await pool.request("/v1/responses", new URLSearchParams(), new Headers(),
      Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
    assert.equal(reply.status, 429)
    await reply.text()
    t.mock.timers.tick(5 * 60_000)
  }
  assert.ok(refused <= 2, `${refused} refused requests`)
})

test("a quota read keeps a pause that quota coming back does not end", async t => {
  const reset = Date.now() + 5 * 86400_000
  const spent = { left: 0, renews: reset }
  let during = () => {}
  let usage: object = week(Date.now() + 604800_000)
  const pool = new Pool(fixture(t), {}, async () => {
    during()
    return Response.json(usage)
  })
  const [account, other] = pool.accounts
  // A longer limit is reached while the read is in flight.
  account.week = spent
  pool.usageLimit(undefined, account, reset - 60_000)
  during = () => pool.usageLimit(undefined, account, reset)
  await pool.quota(account)
  assert.equal(account.blockedUntil, reset)
  assert.equal(account.usageBlockedUntil, reset)
  during = () => {}

  // The reply leaves out the window that was spent.
  account.week = spent
  usage = { rate_limit: null }
  await pool.quota(account)
  assert.equal(account.blockedUntil, reset)

  // The account also waits for something else.
  usage = week(Date.now() + 604800_000)
  other.week = spent
  pool.usageLimit(undefined, other, Date.now() + 60_000)
  other.blockedUntil = reset
  await pool.quota(other)
  assert.equal(other.blockedUntil, reset)
})

test("a failed token renewal does not shorten a longer usage limit", async t => {
  const reset = Date.now() + 5 * 86400_000
  // The renewal happens before the request when the token expired, and after it when the provider refuses the token.
  for (const expired of [true, false]) {
    const pool = new Pool(fixture(t), { TELEPROXY_CODEX_CLIENT_ID: "test" }, async url => {
      if (String(url).endsWith("/responses")) return new Response(null, { status: 401 })
      pool.usageLimit(undefined, account, reset)
      throw new Error("offline")
    })
    pool.accounts.length = 1
    const [account] = pool.accounts
    if (expired) account.credentials.expired = new Date(Date.now() - 1).toISOString()
    await pool.request("/v1/responses", new URLSearchParams(), new Headers(), Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
    assert.equal(account.blockedUntil, reset)
  }
})

test("Pool.tick proactively renews expiring OAuth tokens before quotaInterval elapses", async t => {
  const dir = fixture(t)
  const calls: string[] = []
  const exp = Math.floor(Date.now() / 1000) + 7200
  const token = `fresh.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`
  const pool = new Pool(dir, { TELEPROXY_CODEX_CLIENT_ID: "test" }, async url => {
    calls.push(String(url))
    return Response.json({ access_token: token, refresh_token: "rotated-proactive" })
  })
  const [soon, later] = pool.accounts
  soon.checked = later.checked = Date.now()
  soon.credentials.expired = new Date(Date.now() + 3 * 60_000).toISOString()
  await pool.tick()
  assert.deepEqual(calls, ["https://auth.openai.com/oauth/token"])
  assert.equal(soon.credentials.access_token, token)
  assert.equal(soon.expiresAt, exp * 1000)
  assert.equal(JSON.parse(readFileSync(soon.path, "utf8")).refresh_token, "rotated-proactive")

  const readOnly = new Pool(dir, { TELEPROXY_CODEX_CLIENT_ID: "test", TELEPROXY_POOL_READ_ONLY: "1" }, async () => {
    assert.fail("read-only pool must not renew")
  })
  readOnly.accounts[0].checked = readOnly.accounts[1].checked = Date.now()
  readOnly.accounts[0].credentials.expired = new Date(Date.now() + 3 * 60_000).toISOString()
  await readOnly.tick()
  assert.equal(readOnly.accounts[0].needsLogin, undefined)
})

test("429 failover overlaps limit-body draining with the retry while settling blockedUntil before returning", { timeout: 5000 }, async t => {
  const reset = Math.floor(Date.now() / 1000) + 3600
  let markRetryStarted!: () => void
  const retryStarted = new Promise<void>(resolve => { markRetryStarted = resolve })
  let call = 0
  const pool = new Pool(fixture(t), {}, async () => {
    if (++call === 1) {
      const stream = new ReadableStream({
        async start(controller) {
          await retryStarted
          controller.enqueue(Buffer.from(JSON.stringify({ error: { type: "usage_limit_reached", resets_at: reset } })))
          controller.close()
        },
      })
      return new Response(stream, { status: 429, headers: { "content-type": "application/json" } })
    }
    markRetryStarted()
    return new Response("ok")
  })
  const [owner, other] = pool.accounts
  owner.week = { left: 100, renews: reset * 1000 }
  other.week = { left: 50, renews: reset * 1000 }
  const reply = await pool.request("/v1/responses", new URLSearchParams(), new Headers({ "thread-id": "fresh" }),
    Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(5000))
  assert.equal(await reply.text(), "ok")
  assert.equal(call, 2)
  assert.equal(owner.usageBlockedUntil, reset * 1000)
  assert.equal(owner.blockedUntil, reset * 1000)
})

test("a failed chat retry stays handled while the 429 response drains", async t => {
  let calls = 0
  let closing: NodeJS.Immediate | undefined
  const pool = new Pool(fixture(t), {}, async () => {
    if (++calls === 1) {
      const body = new ReadableStream({
        start(controller) { closing = setImmediate(() => controller.close()) },
        cancel() { clearImmediate(closing) },
      })
      return new Response(body, { status: 429, headers: { "content-type": "application/json" } })
    }
    return new Response("", { headers: { "content-type": "text/event-stream" } })
  })
  const body = Buffer.from(JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] }))
  await assert.rejects(pool.request("/v1/chat/completions", new URLSearchParams(), new Headers(), body,
    AbortSignal.timeout(5000)), { name: "TruncatedStreamError" })
  assert.equal(calls, 2)
})

for (const [name, endpoint, extra] of [
  ["a Responses stream", "/v1/responses", { stream: true }],
  ["a chat stream", "/v1/chat/completions", { stream: true }],
  ["a chat reply without streaming", "/v1/chat/completions", {}],
] as const) {
  test(`a 429 body that never ends does not hold back ${name}`, { timeout: 5000 }, async t => {
    const created = 'data: {"type":"response.created","response":{"id":"resp_1","created_at":1,"model":"test"}}\n\n'
    const completed = 'data: {"type":"response.output_text.delta","delta":"hi"}\n\ndata: {"type":"response.completed","response":{"id":"resp_1","created_at":1,"model":"test","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n'
    const held = "stream" in extra
    let calls = 0
    let limitClosed: Promise<unknown> | undefined
    let winner: ServerResponse | undefined
    const provider = createServer((req, res) => {
      req.resume()
      if (++calls % 2) {
        limitClosed = once(res, "close")
        res.writeHead(429, { "content-type": "application/json" }).write('{"error":')
        return
      }
      winner = res
      res.writeHead(200, { "content-type": "text/event-stream" }).write(created)
      if (!held) res.end(completed)
    })
    provider.listen(0, "127.0.0.1")
    await once(provider, "listening")
    t.after(() => { provider.closeAllConnections(); provider.close() })
    const http: typeof fetch = (_, init) => keepAliveFetch(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`, init)
    const body = Buffer.from(JSON.stringify(endpoint === "/v1/responses" ? { model: "test", input: "hello", ...extra }
      : { model: "test", messages: [{ role: "user", content: "hello" }], ...extra }))
    const sse = new Response(created + completed, { headers: { "content-type": "text/event-stream" } })
    const expected = await (endpoint === "/v1/responses" ? sse : await chatReply(sse, held, false)).text()

    for (const cancel of held ? [false, true] : [false]) {
      const pool = new Pool(fixture(t), {}, http)
      // No deadline ends the limited body: only the winning reply does.
      const reply = await pool.request(endpoint, new URLSearchParams(), new Headers(), body, new AbortController().signal)
      assert.equal(reply.status, 200)
      if (cancel) {
        const reader = reply.body!.getReader()
        assert.equal((await reader.read()).done, false)
        await reader.cancel()
      } else {
        if (held) winner!.end(completed)
        assert.equal(await reply.text(), expected)
      }
      await limitClosed
      assert.deepEqual(pool.accounts.map(account => account.busy), [0, 0])
    }
  })
}

test("parseRequestBody scans top-level fields without full decode and matches JSON.parse error semantics", async () => {
  const complex = Buffer.from(JSON.stringify({
    nested: { model: "wrong", text: 'escaped \\"quote\\" and slash \\\\', arr: [{ previous_response_id: "nope" }] },
    model: "first-model",
    prompt_cache_key: "cache-1",
    previous_response_id: "resp_1",
  }))
  const ok = parseRequestBody(complex, false)
  assert.ok(!(ok instanceof Response))
  assert.deepEqual(ok.payload, { model: "first-model", prompt_cache_key: "cache-1", previous_response_id: "resp_1" })

  // Unicode-escaped keys and duplicate keys (last-wins)
  const escapedAndDup = Buffer.from(
    '{"model":123,"\\u006dodel":"final-model","prompt_cache_key":"old","\\u0070rompt_cache_key":"new","previous_response_id":99,"\\u0070revious_response_id":"resp_2","escaped":"a\\\\\\"b\\\\"}',
  )
  const parsed = parseRequestBody(escapedAndDup, false)
  assert.ok(!(parsed instanceof Response))
  assert.deepEqual(parsed.payload, { model: "final-model", prompt_cache_key: "new", previous_response_id: "resp_2" })

  // Null previous_response_id is valid and clears an earlier string
  const nullPrev = parseRequestBody(Buffer.from('{"model":"ok","previous_response_id":"resp_1","previous_response_id":null}'), false)
  assert.ok(!(nullPrev instanceof Response))
  assert.deepEqual(nullPrev.payload, { model: "ok", prompt_cache_key: undefined, previous_response_id: undefined })

  // Place invalid bytes in each position of a four-byte scan, next to UTF-8.
  for (let pad = 0; pad < 4; pad++) {
    for (const invalid of ["\x00", "\x1f", "\\q", '"']) {
      const raw = '{"model":"x","input":["' + "a".repeat(pad) + invalid + '🌍text"]}'
      const result = parseRequestBody(Buffer.from(raw), false)
      assert.ok(result instanceof Response)
      assert.equal(result.status, 400)
      assert.equal((await result.json()).error.message, "Invalid JSON: the request body is not valid JSON. Send one JSON object.")
    }
  }

  // Invalid JSON cases
  for (const raw of ["{invalid", '{"model":"x",}', '{"model":"x"} trailing', '{"model":"x","a":[1,2}}', "",
    '{"model":"x","input":[1,]}', '{"model":"x","input":{"a" true}}', '{"model":"x","input":[01]}',
    '{"model":"x","input":["\\q"]}', '{"model":"x","input":{"\\u123Z":1}}', '{"model":"x","input":"a\nb"}',
  ]) {
    const res = parseRequestBody(Buffer.from(raw), false)
    assert.ok(res instanceof Response, raw)
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.message, "Invalid JSON: the request body is not valid JSON. Send one JSON object.")
  }

  // Missing or non-string model / non-object JSON
  for (const raw of ["{}", "[]", "null", "123", '{"model":42}', '{"model":"a","model":null}']) {
    const res = parseRequestBody(Buffer.from(raw), false)
    assert.ok(res instanceof Response, raw)
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.message, 'A model is required: the request body must be a JSON object with a "model" field that is a string.')
  }

  // Invalid previous_response_id
  for (const [raw, type] of [['{"model":"x","previous_response_id":123}', "number"], ['{"model":"x","previous_response_id":{}}', "object"]]) {
    const res = parseRequestBody(Buffer.from(raw), false)
    assert.ok(res instanceof Response, raw)
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.message, `Invalid previous response ID: "previous_response_id" must be a string or null, not ${type}.`)
  }

  // Aligned & unaligned buffers (byteOffset % 4 === 0..3) with valid escapes, UTF-8, and >64B strings across 16-byte SWAR lanes
  const validLong = JSON.stringify({
    input: [
      "x".repeat(80) + 'quote\\"slash\\\\solidus/b\bf\fn\nr\rt\t' + "é中🚀".repeat(12) + "y".repeat(65),
    ],
    hex: "\u0041\u0000\uAbCd",
    model: "gpt-5",
    prompt_cache_key: "aligned-key",
  })
  const validLongBuf = Buffer.from(validLong)
  for (let shift = 0; shift < 4; shift++) {
    const carrier = Buffer.alloc(shift + validLongBuf.length)
    validLongBuf.copy(carrier, shift)
    const slice = carrier.subarray(shift)
    const res = parseRequestBody(slice, false)
    assert.ok(!(res instanceof Response), `shift=${shift}`)
    assert.deepEqual(res.payload, { model: "gpt-5", prompt_cache_key: "aligned-key", previous_response_id: undefined })
  }

  // Invalid escapes, truncated \uXXXX, and unescaped control chars across all 16 SWAR lane offsets
  for (let pad = 0; pad < 20; pad++) {
    const prefix = "a".repeat(pad)
    for (const bad of [
      `{"model":"x","s":"${prefix}\\a"}`,
      `{"model":"x","s":"${prefix}\\x41"}`,
      `{"model":"x","s":"${prefix}\\u123"}`,
      `{"model":"x","s":"${prefix}\\u123g"}`,
      `{"model":"x","s":"${prefix}\\u1234`,
      `{"model":"x","s":"${prefix}\\u12`,
      `{"model":"x","s":"${prefix}\\`,
      `{"model":"x","s":"${prefix}\x00tail"}`,
      `{"model":"x","s":"${prefix}\x09tail"}`,
      `{"model":"x","s":"${prefix}\x1ftail"}`,
    ]) {
      const buf = Buffer.alloc(1 + Buffer.byteLength(bad))
      Buffer.from(bad).copy(buf, 1)
      const res = parseRequestBody(buf.subarray(1), false)
      assert.ok(res instanceof Response, `expected 400 for pad=${pad} raw=${JSON.stringify(bad)}`)
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error.message, "Invalid JSON: the request body is not valid JSON. Send one JSON object.")
    }
  }
})

test("Pool holds account.busy for active SSE streams and releases on close, cancel, or abort", async t => {
  let closeStream!: () => void
  const pool = new Pool(fixture(t), {}, async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('data: {"type":"response.created","response":{"id":"r1"}}\n\n'))
        closeStream = () => controller.close()
      },
    })
    return new Response(stream, { headers: { "content-type": "text/event-stream" } })
  })
  const send = (signal: AbortSignal) => pool.request("/v1/responses", new URLSearchParams(), new Headers(),
    Buffer.from(JSON.stringify({ model: "test" })), signal)

  // Held until stream completes
  const first = await send(AbortSignal.timeout(5000))
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 1)
  closeStream()
  await first.text()
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 0)

  // Released on cancel
  const second = await send(AbortSignal.timeout(5000))
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 1)
  await second.body?.cancel()
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 0)

  // Released on signal abort
  const ac = new AbortController()
  const third = await send(ac.signal)
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 1)
  ac.abort()
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 0)
  await third.body?.cancel()
  assert.equal(pool.accounts.reduce((sum, a) => sum + a.busy, 0), 0)
})

test("Pool.quota coalesces concurrent usage calls and retains Codex plan and resetCredits", async t => {
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const payload = {
    plan_type: "promax",
    rate_limit_reset_credits: { available_count: 3, applicable_available_count: 2 },
    rate_limit: {
      primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600 },
    },
  }
  const pool = new Pool(fixture(t), {}, async () => {
    calls++
    if (calls === 1) await gate
    return Response.json(payload)
  })
  const account = pool.accounts[0] as typeof pool.accounts[0] & {
    plan?: "pro" | "promax" | "plus"
    resetCredits?: { available: number, applicable: number }
  }
  const pending = Promise.all([pool.quota(account), pool.quota(account), pool.quota(account)])
  release()
  const results = await pending
  assert.equal(calls, 1)
  assert.equal(results.length, 3)
  assert.equal(account.plan, "promax")
  assert.deepEqual(account.resetCredits, { available: 3, applicable: 2 })

  // Next call after completion starts a fresh fetch
  await pool.quota(account)
  assert.equal(calls, 2)
})

function hold() {
  let resolve!: () => void
  return { promise: new Promise<void>(done => { resolve = done }), resolve }
}

test("Pool.quota shares concurrent credit reads per sign-in and never shares a redemption", async t => {
  const credits = "rate-limit-reset-credits"
  const sent: string[] = []
  let gate = hold()
  let status = 200
  const pool = new Pool(fixture(t), { TELEPROXY_ALLOW_RESETS: "1" }, async (url, init) => {
    const token = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "")
    sent.push(`${init?.method} ${String(url).split("/wham/")[1]} ${token}`)
    const call = sent.length
    await gate.promise
    return Response.json({ call, token, body: init?.body ?? null }, { status })
  })
  const [b, c] = pool.accounts
  const settle = async <T>(reads: Promise<T>[]) => {
    const pending = Promise.allSettled(reads)
    gate.resolve()
    const results = await pending
    gate = hold()
    return results.map(r => r.status === "fulfilled" ? r.value : (r.reason as Error).message)
  }
  const many = (account = b) => Array.from({ length: 50 }, () => pool.quota(account, credits))

  // Each subscription sends one request, and a usage read does not stand in for a credit read.
  const shared = await settle([...many(b), ...many(c), pool.quota(b)])
  assert.deepEqual([...sent].sort(), [`GET ${credits} private-b`, `GET ${credits} private-c`, "GET usage private-b"])
  assert.equal(new Set(shared.slice(0, 50)).size, 1)
  assert.equal(new Set(shared.slice(50, 100)).size, 1)
  assert.deepEqual([shared[0], shared[50]].map(r => (r as { token: string }).token), ["private-b", "private-c"])

  // A finished read is not reused, and a failed one leaves nothing behind.
  sent.length = 0
  status = 503
  assert.deepEqual(await settle(many()), Array(50).fill("Quota unavailable"))
  assert.equal(sent.length, 1)
  status = 200
  assert.equal((await settle([pool.quota(b, credits)]) as { token: string }[])[0].token, "private-b")
  assert.equal(sent.length, 2)

  // A new sign-in during a read gets its own answer, and the older read finishing does not drop the newer one.
  sent.length = 0
  const old = gate
  const before = pool.quota(b, credits)
  while (sent.length < 1) await sleep(1)
  b.credentials = { ...b.credentials, access_token: "private-b2" }
  gate = hold()
  const after = pool.quota(b, credits)
  while (sent.length < 2) await sleep(1)
  old.resolve()
  assert.equal((await before as { token: string }).token, "private-b")
  const [first, second] = await settle([after, pool.quota(b, credits)])
  assert.equal(first, second)
  assert.equal((first as { token: string }).token, "private-b2")
  assert.equal(sent.length, 2)

  // Redemptions are all sent, also with the same request ID and beside a credit read.
  sent.length = 0
  const consume = credits + "/consume"
  const redeemed = await settle([pool.quota(b, credits), ...["1", "1", "2"].map(id => pool.quota(b, consume, id))])
  assert.deepEqual([...sent].sort(), [`GET ${credits} private-b2`, ...Array(3).fill(`POST ${consume} private-b2`)])
  assert.deepEqual(redeemed.slice(1).map(r => JSON.parse((r as { body: string }).body).redeem_request_id), ["1", "1", "2"])
})

test("credit reads share renewed credentials until a successful redemption", async t => {
  const credits = "rate-limit-reset-credits"
  const started = hold()
  const before = hold()
  const after = hold()
  let reads = 0
  const pool = new Pool(fixture(t), { TELEPROXY_ALLOW_RESETS: "1", TELEPROXY_CODEX_CLIENT_ID: "client" }, async (url, init) => {
    if (String(url).endsWith("/oauth/token")) return Response.json({ access_token: "renewed", expires_in: 3600 })
    if (init?.method === "POST") return Response.json({ outcome: "reset" })
    const call = ++reads
    started.resolve()
    await (call === 1 ? before : after).promise
    return Response.json({ call })
  })
  const [account] = pool.accounts
  account.credentials.expired = new Date(0).toISOString()
  const read = () => pool.quota(account, credits)
  const first = read()
  await started.promise
  const joined = read()
  await pool.quota(account, credits + "/consume", "1")
  assert.equal(reads, 1)

  const current = read()
  before.resolve()
  assert.deepEqual(await first, { call: 1 })
  assert.equal(await joined, await first)
  const latest = read()
  after.resolve()
  assert.deepEqual(await current, { call: 2 })
  assert.equal(await latest, await current)
  assert.equal(reads, 2)
})

test("failed quota checks and renewals close their sockets and keep their errors", async t => {
  const sockets = new Set<unknown>()
  let opened = 0
  let status = 503
  // The body never ends, so only the client can close the socket.
  const server = createServer((_req, res) => { res.writeHead(status, { "retry-after": "120" }).write("error") })
  server.on("connection", socket => {
    opened++
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const local: typeof fetch = (_url, init) => keepAliveFetch(origin, init)
  const released = async (count: number) => {
    const deadline = Date.now() + 2000
    while (sockets.size && Date.now() < deadline) await sleep(5)
    assert.equal(sockets.size, 0)
    assert.equal(opened, count)
    opened = 0
  }

  const env = { TELEPROXY_CODEX_CLIENT_ID: "test" }
  const pool = new Pool(fixture(t), env, local)
  const [b, c] = pool.accounts
  for (const operation of ["usage", "rate-limit-reset-credits"]) {
    await Promise.all(Array.from({ length: 10 }, () =>
      assert.rejects(pool.quota({ ...b, credentials: { ...b.credentials } }, operation), { message: "Quota unavailable" })))
    await released(10)
  }
  status = 429
  await assert.rejects(pool.quota(b), { message: "Quota unavailable" })
  assert.ok(b.checkAfter! > Date.now() + 100_000)
  await released(1)

  for (const [code, needsLogin] of [[503, undefined], [403, true]] as const) {
    status = code
    const expired = { ...c, expiresAt: 0, expiresAtRaw: undefined, credentials: { ...c.credentials, expired: new Date(1000).toISOString() } }
    await assert.rejects(fresh(expired as typeof c, env, local), { message: "Provider refused renewal" })
    assert.equal(expired.needsLogin, needsLogin)
    await released(1)
  }
})

test("high HTTP turn-state volume never evicts live WebSocket session affinity", async t => {
  const pool = new Pool(fixture(t), {})
  const [owner] = pool.accounts
  const headers = new Headers({ session_id: "ws-protected" })
  pool.acceptWebSocket(headers, undefined, owner)
  for (let i = 0; i < 4200; i++) pool.bindTurnState(`turn-${i}`, pool.accounts[1])
  assert.equal(await pool.select({}, headers), owner)
})

test("chatReply handles streaming/non-streaming tool calls, usage, and truncation", async () => {
  const response = { id: "resp_1", created_at: 42, model: "gpt-5" }
  const callItem = { type: "function_call", call_id: "call_9", name: "search", arguments: "" }
  const events = [
    { type: "response.created", response },
    { type: "response.output_text.delta", delta: "hi " },
    { type: "response.output_item.added", output_index: 1, item: callItem },
    { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"q":"ok"}' },
    { type: "response.completed", response: {
      ...response,
      output: [
        { type: "message", content: [{ type: "output_text", text: "hi " }] },
        { ...callItem, arguments: '{"q":"ok"}' },
      ],
      usage: {
        input_tokens: 10, output_tokens: 5, total_tokens: 15,
        input_tokens_details: { cached_tokens: 8 }, output_tokens_details: { reasoning_tokens: 3 },
      },
    } },
  ]
  const raw = events.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("")
  const chunked = () => {
    const bytes = Buffer.from(raw)
    let offset = 0
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close()
        const end = Math.min(offset + 29, bytes.length)
        controller.enqueue(bytes.subarray(offset, end))
        offset = end
      },
    }), { headers: { "content-type": "text/event-stream" } })
  }

  // Streaming with include_usage
  const streamed = await chatReply(chunked(), true, true)
  const text = await streamed.text()
  assert.ok(text.endsWith("data: [DONE]\n\n"))
  const frames = text.trim().split("\n\n").slice(0, -1).map(block => JSON.parse(block.slice(6)))
  assert.equal(frames[0].choices[0].delta.role, "assistant")
  assert.equal(frames[1].choices[0].delta.content, "hi ")
  assert.equal(frames[2].choices[0].delta.tool_calls[0].id, "call_9")
  assert.equal(frames[3].choices[0].delta.tool_calls[0].function.arguments, '{"q":"ok"}')
  assert.equal(frames[4].choices[0].finish_reason, "tool_calls")
  assert.deepEqual(frames[5].usage, {
    prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    prompt_tokens_details: { cached_tokens: 8 }, completion_tokens_details: { reasoning_tokens: 3 },
  })

  // Non-streaming skips deltas and extracts completion
  const buffered = await (await chatReply(chunked(), false, false)).json()
  assert.equal(buffered.choices[0].message.content, "hi ")
  assert.equal(buffered.choices[0].message.tool_calls[0].function.arguments, '{"q":"ok"}')
  assert.equal(buffered.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(buffered.usage, frames[5].usage)

  // Streaming truncation throws TruncatedStreamError
  const truncatedStream = await chatReply(new Response('data: {"type":"response.created","response":{"id":"r","created_at":1,"model":"m"}}\n\n', {
    headers: { "content-type": "text/event-stream" },
  }), true, false)
  await assert.rejects(truncatedStream.text(), { name: "TruncatedStreamError" })

  // Non-streaming truncation throws TruncatedStreamError
  await assert.rejects(chatReply(new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n', {
    headers: { "content-type": "text/event-stream" },
  }), false, false), { name: "TruncatedStreamError" })

  // Non-streaming response.failed throws Missing completion (not TruncatedStreamError)
  await assert.rejects(chatReply(new Response('data: {"type":"response.failed","response":{"error":{"message":"boom"}}}\n\n', {
    headers: { "content-type": "text/event-stream" },
  }), false, false), /Missing completion/)

  // Streaming prefilter skips reasoning deltas and .done snapshots (including chunks with only skipped events),
  // while still parsing events when the `event:` line is omitted
  const skippedChunk = [
    'event: response.reasoning_summary_part.added\ndata: {"type":"response.reasoning_summary_part.added","part":{"text":""}}\n\n',
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"thinking..."}\n\n',
    'event: response.reasoning_text.delta\ndata: {not even valid json because prefiltered}\n\n',
    'event: response.output_text.done\ndata: {"type":"response.output_text.done","text":"hello world"}\n\n',
    'event: response.content_part.done\ndata: {"type":"response.content_part.done"}\n\n',
    'event: response.output_item.done\ndata: {"type":"response.output_item.done"}\n\n',
  ].join("")
  const mixedChunks = [
    'data: {"type":"response.created","response":{"id":"resp_mix","created_at":99,"model":"gpt-5"}}\n\n',
    skippedChunk,
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello "}\n\n',
    skippedChunk,
    'data: {"type":"response.output_text.delta","delta":"world"}\n\n',
    'data: {"type":"response.completed","response":{"id":"resp_mix","created_at":99,"model":"gpt-5","output":[{"type":"message","content":[{"type":"output_text","text":"hello world"}]}]}}\n\n',
  ]
  const mixedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of mixedChunks) controller.enqueue(Buffer.from(c))
      controller.close()
    },
  })
  const mixedReply = await chatReply(new Response(mixedStream, { headers: { "content-type": "text/event-stream" } }), true, false)
  const mixedText = await mixedReply.text()
  assert.ok(mixedText.endsWith("data: [DONE]\n\n"))
  const mixedFrames = mixedText.trim().split("\n\n").slice(0, -1).map(block => JSON.parse(block.slice(6)))
  assert.equal(mixedFrames.length, 4)
  assert.equal(mixedFrames[0].choices[0].delta.role, "assistant")
  assert.equal(mixedFrames[1].choices[0].delta.content, "hello ")
  assert.equal(mixedFrames[2].choices[0].delta.content, "world")
  assert.equal(mixedFrames[3].choices[0].finish_reason, "stop")

  // Omitted `event:` error frame still fails the stream
  const omittedErr = await chatReply(new Response('data: {"type":"error","error":{"message":"bad"}}\n\n', {
    headers: { "content-type": "text/event-stream" },
  }), true, false)
  await assert.rejects(omittedErr.text(), /Chat generation failed/)
})

test("streaming passthrough tracks bytes, enforces 413 on Content-Length and chunked overflow, and reuses keep-alive sockets", async t => {
  let upstreamConnections = 0
  let upstreamHits = 0
  const upstream = createServer(async (req, res) => {
    upstreamHits++
    let size = 0
    try {
      for await (const chunk of req as AsyncIterable<Buffer>) size += chunk.byteLength
    } catch {
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ received: size }))
  })
  upstream.on("connection", () => { upstreamConnections++ })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  const metrics: Array<{ endpoint: string, bytes: number, failed: boolean }> = []
  const clientToken = "k".repeat(48)
  const config = loadConfig({
    TELEPROXY_PORT: "0",
    TELEPROXY_CLIENT_TOKEN: clientToken,
    TELEPROXY_UPSTREAM_URL: upstreamUrl,
    TELEPROXY_UPSTREAM_KEY: "u".repeat(48),
  })
  const server = createTeleproxy(config, () => {}, event => metrics.push({ endpoint: event.endpoint, bytes: event.bytes, failed: event.failed }))
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const proxyUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  // Sequential POSTs reuse keep-alive upstream socket and record exact streamed bytes
  const body = JSON.stringify({ model: "test", input: "x".repeat(4096) })
  for (let i = 0; i < 2; i++) {
    const res = await keepAliveFetch(proxyUrl + "/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
      body,
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { received: Buffer.byteLength(body) })
  }
  assert.equal(upstreamHits, 2)
  assert.equal(upstreamConnections, 1)
  assert.equal(metrics.length, 2)
  assert.equal(metrics[0].bytes, Buffer.byteLength(body))
  assert.equal(metrics[0].failed, false)

  // Oversized Content-Length rejected with 413 before reaching upstream
  const tooBigHeader = await new Promise<number>((resolve, reject) => {
    const req = request(proxyUrl + "/v1/responses", {
      method: "POST",
      headers: {
        authorization: `Bearer ${clientToken}`,
        "content-type": "application/json",
        "content-length": String(32 * 1024 * 1024 + 1),
      },
    }, res => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on("error", reject)
    req.flushHeaders()
  })
  assert.equal(tooBigHeader, 413)
  assert.equal(upstreamHits, 2)

  // Chunked overflow > 32 MiB aborts streaming passthrough with 413
  const chunk = Buffer.alloc(1024 * 1024, 0x61)
  const chunkedStatus = await new Promise<number>((resolve, reject) => {
    const req = request(proxyUrl + "/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json", "transfer-encoding": "chunked" },
    }, res => { res.resume(); resolve(res.statusCode ?? 0) })
    req.on("error", () => {})
    void (async () => {
      try {
        for (let i = 0; i < 33; i++) {
          if (req.destroyed) break
          if (!req.write(chunk)) await once(req, "drain")
        }
        if (!req.destroyed) req.end()
      } catch (error) {
        if (!req.destroyed) reject(error)
      }
    })()
  })
  assert.equal(chunkedStatus, 413)
})

test("keepAliveFetch aborts before its request has a socket", async t => {
  const upstream = createServer((_req, res) => res.flushHeaders())
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const controller = new AbortController()
  const pending = keepAliveFetch(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, { signal: controller.signal })
  controller.abort()
  const result = await Promise.race([
    pending.catch(error => error),
    new Promise(resolve => setImmediate(() => resolve("still pending"))),
  ])
  assert.equal(result, controller.signal.reason)
})

test("100 replies held open at once all start without waiting for each other", { timeout: 30_000 }, async t => {
  const held: ServerResponse[] = []
  const upstream = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.write(": open\n\n")
    held.push(res)
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const clientToken = "k".repeat(48)
  const server = createTeleproxy(loadConfig({
    TELEPROXY_PORT: "0", TELEPROXY_CLIENT_TOKEN: clientToken, TELEPROXY_UPSTREAM_KEY: "u".repeat(48), TELEPROXY_TIMEOUT_MS: "5000",
    TELEPROXY_UPSTREAM_URL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
  }), () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`
  // No reply ends before all 100 have started, so a queued request can only end in a 504.
  const replies = await Promise.all(Array.from({ length: 100 }, () => fetch(url, {
    method: "POST", headers: { authorization: `Bearer ${clientToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "test", stream: true, input: "hi" }),
  })))
  assert.deepEqual(replies.filter(reply => reply.status !== 200).map(reply => reply.status), [])
  assert.equal(held.length, 100)
  for (const res of held) res.end()
  await Promise.all(replies.map(reply => reply.text()))
})

test("the idle timeout closes unused upstream sockets and leaves a slow reply alone", { timeout: 30_000 }, async t => {
  const idle = 100
  const upstream = createServer(async (req, res) => {
    req.resume()
    if (req.url === "/slow") {
      // Silent for longer than the idle timeout, both before the headers and between chunks.
      await sleep(idle * 4)
      res.write("a")
      await sleep(idle * 4)
      res.write("b")
      await sleep(idle * 4)
    }
    res.end("c")
  })
  upstream.keepAliveTimeout = 0
  const closed: Promise<unknown>[] = []
  upstream.on("connection", socket => closed.push(once(socket, "close")))
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

  // The agent is private to pool.ts, so take it from the request it sends and shorten its timeout.
  let agent: Agent | undefined
  const onRequest = (message: unknown) => { agent = (message as { request: { agent: Agent } }).request.agent }
  subscribe("http.client.request.start", onRequest)
  t.after(() => unsubscribe("http.client.request.start", onRequest))
  const probe = await keepAliveFetch(url)
  await probe.text()
  assert.ok(agent)
  const { options } = agent as Agent & { options: AgentOptions }
  assert.equal(options.timeout, 60_000)
  agent.destroy()
  await closed[0]
  options.timeout = idle
  t.after(() => { options.timeout = 60_000 })

  assert.equal(await (await keepAliveFetch(url + "/slow")).text(), "abc")
  assert.equal(closed.length, 2)
  // Nothing on the server closes this socket: only the idle timeout can.
  await closed[1]
  assert.equal(await (await keepAliveFetch(url)).text(), "c")
  assert.equal(closed.length, 3)
})

test("keepAliveFetch decodes compressed upstream bodies", async t => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-encoding": "gzip" })
    res.end(gzipSync('{"ok":true}'))
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const reply = await keepAliveFetch(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
  assert.deepEqual(await reply.json(), { ok: true })
})

test("chatReply closes after the final batch even if upstream stays open", async () => {
  for (const type of ["response.completed", "response.incomplete"]) {
    let cancelled = false
    const response = { id: "r", created_at: 1, model: "m", output: [] }
    const source = new ReadableStream({
      start(controller) {
        const events = ["response.created", type].map(type => "data: " + JSON.stringify({ type, response }) + "\n\n")
        controller.enqueue(Buffer.from(events.join("")))
      },
      cancel() { cancelled = true },
    })
    const reply = await chatReply(new Response(source), true, false)
    const reader = reply.body!.getReader()
    assert.match(new TextDecoder().decode((await reader.read()).value), /data: \[DONE\]\n\n$/)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(cancelled)
    assert.equal((await reader.read()).done, true)
  }
})

test("the 503 says why no subscription can take the request and when one is back", async t => {
  const pool = new Pool(fixture(t), {}, async () => new Response("ok"))
  const [first, second] = pool.accounts
  const message = async (headers = new Headers()) => {
    const reply = await pool.request("/v1/responses", new URLSearchParams(), headers,
      Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
    assert.equal(reply.status, 503)
    return (await reply.json()).error.message as string
  }
  assert.match(await message(new Headers({ "x-codex-turn-state": "unknown" })), /no longer knows .* Start a new conversation/)
  first.blockedUntil = Date.now() + 90 * 60_000
  second.week = { left: 0, renews: Date.now() + 3 * 86400_000 }
  second.session = { left: 50, renews: Date.now() + 60 * 60_000 }
  assert.match(await message(), /^All 2 Codex subscriptions are out of quota or cooling down\. The first one is back in 1 h 30 min \(\w{3},? \d\d:\d\d\)\.$/)
  first.needsLogin = true
  assert.match(await message(), /back in (3 d 0 h|2 d 23 h) .*1 of them needs a new sign-in\. Run `everyplace teleproxy login codex <name>`/)
  second.needsLogin = true
  assert.match(await message(), /^All 2 Codex subscriptions need a new sign-in\./)
  pool.accounts.length = 0
  assert.match(await message(), /^No Codex subscription is connected\./)
})

test("an unpinned request gets 429 with the first renewal when every subscription is out of quota", async t => {
  const pool = new Pool(fixture(t), {}, async () => assert.fail("must not send without quota"))
  const [first, second] = pool.accounts
  const now = Date.now()
  const post = (headers = new Headers()) => pool.request("/v1/responses", new URLSearchParams(), headers,
    Buffer.from(JSON.stringify({ model: "test" })), AbortSignal.timeout(1000))
  first.week = { left: 0, renews: now + 5 * 86400_000 }
  second.week = { left: 0, renews: now + 3 * 86400_000 }
  const reply = await post()
  assert.equal(reply.status, 429)
  const limit = (await reply.json()).error
  assert.equal(limit.resets_at, Math.floor((now + 3 * 86400_000) / 1000))
  assert.match(limit.message, /^Every Codex subscription is out of quota\. The first one is back in (3 d 0 h|2 d 23 h) \(.+\)\.$/)
  assert.ok(Math.abs(Number(reply.headers.get("retry-after")) - 3 * 86400) < 5)
  // Nothing recorded: no account carries a usage limit and no session is bound for recovery.
  assert.equal(pool.accounts.some(a => a.usageBlockedUntil || a.blockedUntil > now), false)
  assert.equal(pool.recoverCodex({ sessionId: "s", failedAt: new Date().toISOString(), model: "test" }), false)

  for (const [setup, status] of [
    [() => { second.week = { left: 100, renews: now + 86400_000 }; second.blockedUntil = now + 60_000 }, 503],
    [() => { second.week = { left: 0, renews: now + 3 * 86400_000 }; second.needsLogin = true }, 503],
    [() => { second.needsLogin = false; second.week = { left: 0, renews: null } ; first.week = { left: 0, renews: null } }, 503],
    [() => { first.needsLogin = second.needsLogin = true }, 503],
    [() => { pool.accounts.length = 0 }, 503],
  ] as const) {
    setup()
    assert.equal((await post()).status, status)
  }
  assert.equal((await post(new Headers({ "x-codex-turn-state": "unknown" }))).status, 503)
})

test("Codex callers that say they are automated drain the tail, and the actor never reaches the provider", { timeout: 5000 }, async t => {
  const received: Headers[] = []
  const dir = fixture(t)
  const pool = new Pool(dir, {}, async (_, init) => {
    received.push(new Headers(init?.headers))
    return Response.json({ id: "resp_1" })
  })
  const [b, c] = pool.accounts
  const checked = Date.now() - 1000
  Object.assign(b, { checked, week: { left: 1, renews: checked + 86_400_000 } })
  Object.assign(c, { checked, week: { left: 80, renews: checked + 5 * 86_400_000 } })
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const proxy = createTeleproxy(config, () => {})
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  t.after(() => { proxy.close() })
  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/v1/responses`
  const post = async (headers: Record<string, string> = {}) => {
    await fetch(url, { method: "POST", headers: { "x-api-key": config.clientToken, "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "test", input: [] }) }).then(response => response.text())
    return received.at(-1)!.get("authorization")
  }
  assert.equal(await post(), "Bearer private-c")
  assert.equal(await post({ "whoacted-actor": "kind=service; origin=babysitter" }), "Bearer private-b")
  assert.equal(await post({ originator: "codex_exec" }), "Bearer private-b")
  assert.equal(await post({ "whoacted-actor": "kind=person" }), "Bearer private-c")
  assert.equal(await post({ "whoacted-actor": "kind=service; origin=../etc" }), "Bearer private-c")
  assert.equal(await post({ originator: "codex_cli_rs" }), "Bearer private-c")
  // A conversation keeps its account whoever sends the next turn.
  assert.equal(await post({ "thread-id": "pinned" }), "Bearer private-c")
  assert.equal(await post({ "thread-id": "pinned", "whoacted-actor": "kind=service; origin=babysitter" }), "Bearer private-c")
  assert.equal(await post({ "thread-id": "other", "whoacted-actor": "kind=service; origin=babysitter" }), "Bearer private-b")
  for (const headers of received) assert.equal(headers.get("whoacted-actor"), null)
})

test("confirmed Codex cancellation drains a started turn and isolates its continuation", async t => {
  const model = "gpt-6.3-astra"
  const sent: string[] = []
  const pool = new Pool(fixture(t), {}, async (_, init) => {
    assert.equal(JSON.parse(String(Buffer.from(init?.body as Uint8Array))).model, model)
    sent.push(new Headers(init?.headers).get("chatgpt-account-id")!)
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  })
  const [owner, other] = pool.accounts
  const headers = new Headers({ session_id: "started" })
  pool.acceptWebSocket(headers, "original", owner)
  const post = (headers: Headers) => pool.request("/v1/responses", new URLSearchParams(), headers,
    Buffer.from(JSON.stringify({ model })), AbortSignal.timeout(1000))
  const started = await post(headers)
  assert.equal(owner.busy, 1)
  owner.credentials.cancelledSubscriptionEndsAt = new Date(Date.now() - 1).toISOString()
  assert.equal(await pool.select({ model }, headers), undefined)
  assert.equal(await (await post(new Headers())).text(), "data: [DONE]\n\n")
  assert.equal(await started.text(), "data: [DONE]\n\n")
  assert.equal(owner.busy, 0)
  const auth = await manage(pool, "/auth-files", {})
  assert.ok("files" in auth && auth.files && "disabled" in auth.files[0] && auth.files[0].disabled)
  await assert.rejects(pool.quota(owner), /subscription has ended/)
  headers.set("x-codex-turn-state", "original")
  const stopped = await post(headers)
  assert.equal(stopped.status, 503)
  assert.match((await stopped.json()).error.message, /subscription has ended/i)
  assert.deepEqual(sent, [owner.credentials.account_id, other.credentials.account_id])
})

test("a cancelled Codex subscription cannot rescue a limited session or mask its reset", async t => {
  const pool = new Pool(fixture(t), {})
  const [owner, ended] = pool.accounts
  const now = Date.now()
  const reset = now + 3600_000
  const model = "gpt-6.3-astra"
  ended.checked = now
  ended.week = { left: 93, renews: reset }
  ended.credentials.cancelledSubscriptionEndsAt = new Date(now).toISOString()
  pool.usageLimit(new Headers({ session_id: "limited" }), owner, reset)
  assert.equal(pool.recoverCodex({ sessionId: "limited", failedAt: new Date(now).toISOString(), model }), false)
  assert.equal(await pool.select({ model }, new Headers()), undefined)
  assert.equal(pool.depletedUntil({ model }, new Headers()), reset)
})

test("Codex loads confirmed cancellation dates separately from token expiry", async t => {
  const dir = fixture(t)
  const path = join(dir, "codex-c.json")
  const day = 86400000, now = Date.now()
  const record = JSON.parse(readFileSync(path, "utf8"))
  writeFileSync(path, JSON.stringify({ ...record, cancelledSubscriptionEndsAt: new Date(now + day).toISOString() }))
  const pool = new Pool(dir, {})
  const [b, c] = pool.accounts
  b.week = { left: 80, renews: now + 2 * day }
  c.week = { left: 60, renews: now + 5 * day }
  assert.equal(b.endsAt, undefined)
  assert.equal((await pool.select({}, new Headers()))?.id, c.id)
})

test("a keyed retry avoids the reserve and charges the replacement", async t => {
  const dir = fixture(t)
  const record = JSON.parse(readFileSync(join(dir, "codex-c.json"), "utf8"))
  writeFileSync(join(dir, "codex-d.json"), JSON.stringify({ ...record, account_id: "acct-d" }), { mode: 0o600 })
  const pool = new Pool(dir, {})
  const [first, tail, replacement] = pool.accounts
  const now = Date.now()
  first.week = { left: 80, renews: now + 86400000 }
  tail.week = { left: 1, renews: now + 2 * 86400000 }
  replacement.week = { left: 3, renews: now + 3 * 86400000 }
  const pick = (key: string, exclude?: Set<string>) => pool.select({ prompt_cache_key: key }, new Headers(), exclude)
  assert.equal((await pick("key"))?.id, first.id)
  const excluded = new Set([first.id])
  assert.equal((await pick("key", excluded))?.id, replacement.id)
  assert.equal((await pick("next", excluded))?.id, tail.id)
})

test("chatReply uses data.type for generic SSE messages", async () => {
  for (const prefix of ["", "event: message\n"]) {
    const body = [
      { type: "response.created", response: { id: "r", created_at: 1, model: "m" } },
      { type: "response.output_text.delta", delta: "hello" },
      { type: "response.completed", response: { output: [] } },
    ].map(event => prefix + "data: " + JSON.stringify(event) + "\n\n").join("")
    const text = await (await chatReply(new Response(body), true, false)).text()
    assert.ok(text.includes('"content":"hello"'))
    assert.ok(text.endsWith("data: [DONE]\n\n"))
  }
})

test("chatReply SSE fast paths handle split response.compl|eted, \\u0072esponse.completed, and malformed or anomalous deltas", async () => {
  const nodeSse = (chunks: string[]) => createNodeStreamResponse(
    Readable.from(chunks.map(c => Buffer.from(c, "utf8"))),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )

  // 1. Non-streaming nodeMeta pre-filter catches split `response.compl|eted` even when JSON omits `type`.
  const filler = Array.from({ length: 20 }, (_, i) =>
    `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"tok${i}"}\n\n`,
  ).join("")
  const splitCompleted = await chatReply(nodeSse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"r-split","created_at":1,"model":"gpt-5"}}\n\n',
    filler,
    "event: response.compl",
    'eted\ndata: {"response":{"id":"r-split","created_at":1,"model":"gpt-5","output":[{"type":"message","content":[{"type":"output_text","text":"split-ok"}]}]}}\n\n',
  ]), false, false)
  assert.equal((await splitCompleted.json()).choices[0].message.content, "split-ok")

  // 2. Non-streaming nodeMeta pre-filter catches `\u0072esponse.completed` (including split `\` | `u0072...`).
  const escapedCompleted = await chatReply(nodeSse([
    filler,
    'data: {"type":"\\',
    'u0072esponse.completed","response":{"id":"r-esc","created_at":1,"model":"gpt-5","output":[{"type":"message","content":[{"type":"output_text","text":"esc-ok"}]}]}}\n\n',
  ]), false, false)
  assert.equal((await escapedCompleted.json()).choices[0].message.content, "esc-ok")

  // 3. Non-streaming nodeMeta pre-filter still catches truncated stream at EOF without terminal markers.
  await assert.rejects(
    chatReply(nodeSse([filler, 'data: {"type":"response.output_text.delta","delta":"cut']), false, false),
    TruncatedStreamError,
  )

  // 4. Streaming fast path handles canonical text & refusal deltas with escapes, empty arrays, and UTF-8.
  const canonicalText = await (await chatReply(nodeSse([
    'event: response.created\ndata: {"type":"response.created","response":{"id":"r-fast","created_at":2,"model":"gpt-5"}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"i1","output_index":0,"content_index":0,"delta":"hi \\"world\\"\\ncafé 🚀","logprobs":[]}\n\n',
    'event: response.refusal.delta\ndata: {"type":"response.refusal.delta","delta":"no\\tway"}\n\n',
    // Anomalous valid deltas: escaped slash `\/`, `\u0041`, and duplicate `"delta"` must fall back cleanly.
    'data: {"type":"response.output_text.delta","delta":"a\\/b"}\n\n',
    'data: {"type":"response.output_text.delta","delta":"\\u0041"}\n\n',
    'data: {"type":"response.output_text.delta","delta":"first","delta":"second"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r-fast","created_at":2,"model":"gpt-5","output":[]}}\n\n',
  ]), true, false)).text()
  const frames = canonicalText.trim().split("\n\n").slice(0, -1).map(block => JSON.parse(block.slice(6)))
  assert.deepEqual(
    frames.map(f => f.choices[0].delta),
    [
      { role: "assistant", content: "" },
      { content: 'hi "world"\ncafé 🚀' },
      { refusal: "no\tway" },
      { content: "a/b" },
      { content: "A" },
      { content: "second" },
      {},
    ],
  )

  // 5. Malformed delta JSON MUST still throw SyntaxError (never emitted by fast path).
  for (const badDelta of [
    '{"type":"response.output_text.delta","delta":"ok", INVALID}',
    '{"type":"response.output_text.delta","delta":"ok",}',
    '{"type":"response.output_text.delta","delta":"ok"} trailing',
    '{"type":"response.output_text.delta","delta":"bad\x01ctrl"}',
    '{"type":"response.output_text.delta","delta":"ok","output_index":01}',
  ]) {
    const res = await chatReply(nodeSse([
      'data: {"type":"response.created","response":{"id":"r-bad","created_at":1,"model":"gpt-5"}}\n\n',
      `data: ${badDelta}\n\n`,
    ]), true, false)
    await assert.rejects(res.text(), SyntaxError, `expected SyntaxError for ${badDelta}`)
  }

  // 6. Duplicate `"type":"error"` after `"type":"response.output_text.delta"` must fall back and fail the stream.
  const dupTypeRes = await chatReply(nodeSse([
    'data: {"type":"response.created","response":{"id":"r-dup","created_at":1,"model":"gpt-5"}}\n\n',
    'data: {"type":"response.output_text.delta","delta":"hi","type":"error"}\n\n',
  ]), true, false)
  await assert.rejects(dupTypeRes.text(), /Chat generation failed/)
})

test("Pool.select skips subscriptionEnds for pinned owners, applies new subscriptions.json for unpinned, and invalidates cached cancelledSubscriptionEndsAt", async t => {
  const dir = fixture(t)
  const day = 86_400_000
  const now = Date.now()
  // Add localName to both accounts so subscriptions.json applies.
  for (const name of ["b", "c"]) {
    const path = join(dir, `codex-${name}.json`)
    const record = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify({ ...record, localName: name }), { mode: 0o600 })
  }

  // Absent subscriptions.json returns a shared empty Map instance.
  const empty1 = subscriptionEnds(dir, now)
  const empty2 = subscriptionEnds(dir, now)
  assert.equal(empty1.size, 0)
  assert.strictEqual(empty1, empty2)

  const pool = new Pool(dir, {}, async () => new Response("ok"))
  const [b, c] = pool.accounts
  b.week = { left: 80, renews: now + 2 * day }
  c.week = { left: 60, renews: now + 5 * day }

  // Pin turn-state to b and write a new subscriptions.json that would otherwise favor c.
  pool.bindTurnState("turn-pinned-b", b)
  setSubscriptionEnd(dir, "codex:c", now + day)

  // Pinned select returns b directly and skips applySubscriptionEnds (c.endsAt remains undefined).
  const pinnedPick = await pool.select({}, new Headers({ "x-codex-turn-state": "turn-pinned-b" }))
  assert.equal(pinnedPick?.id, b.id)
  assert.equal(c.endsAt, undefined)

  // Unpinned select picks up the new subscriptions.json and chooses c (earlier deadline).
  const unpinnedPick = await pool.select({}, new Headers())
  assert.equal(unpinnedPick?.id, c.id)
  assert.ok(typeof c.endsAt === "number" && c.endsAt > now)

  // Updating cancelledSubscriptionEndsAt on b invalidates the cached timestamp and shifts unpinned selection to b.
  b.credentials.cancelledSubscriptionEndsAt = new Date(now + 6 * 3600_000).toISOString()
  const updatedPick = await pool.select({}, new Headers())
  assert.equal(updatedPick?.id, b.id)
  assert.equal(b.endsAt, Date.parse(b.credentials.cancelledSubscriptionEndsAt))

  // Pool.request reuses #webSocketOwner lookup for websocket-pinned sessions.
  pool.acceptWebSocket(new Headers({ session_id: "ws-sess-1" }), undefined, c)
  const res = await pool.request(
    "/v1/responses",
    new URLSearchParams(),
    new Headers({ session_id: "ws-sess-1" }),
    Buffer.from(JSON.stringify({ model: "test" })),
    AbortSignal.timeout(1000),
  )
  assert.equal(res.status, 200)
})

test("an open WebSocket drains the current response but refuses another turn after cancellation", { timeout: 5000 }, async t => {
  const dir = fixture(t)
  const pool = new Pool(dir, {})
  const owner = pool.accounts[0]
  pool.acceptWebSocket(new Headers({ session_id: "live" }), undefined, owner)
  const provider = createServer()
  const received: Buffer[] = []
  provider.on("upgrade", (_, peer) => {
    t.after(() => { peer.destroy() })
    peer.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n")
    peer.on("data", chunk => {
      received.push(chunk)
      if (received.length === 1) {
        owner.credentials.cancelledSubscriptionEndsAt = new Date(0).toISOString()
        const done = Buffer.from('{"type":"response.completed"}')
        peer.write(Buffer.concat([Buffer.from([0x81, done.length]), done]))
      } else peer.end()
    })
    peer.on("end", () => peer.destroy())
  })
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  t.after(() => { provider.close() })
  const upstream = pool.upstream.bind(pool)
  pool.upstream = (...args) => ({ ...upstream(...args), target: new URL(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`) })
  const config = loadConfig({ TELEPROXY_CLIENT_TOKEN: "client".repeat(8), TELEPROXY_POOL_DIR: dir })
  config.pool = pool
  const server = createTeleproxy(config, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.close() })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`
  const req = request(url, { headers: { "x-api-key": config.clientToken, session_id: "live", connection: "Upgrade",
    upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } })
  req.end()
  const [, socket] = await once(req, "upgrade")
  t.after(() => { socket.destroy() })
  const create = Buffer.from('{"type":"response.create"}')
  const turn = Buffer.concat([Buffer.from([0x81, 0x80 | create.length, 0, 0, 0, 0]), create])
  socket.write(turn)
  const [response] = await once(socket, "data")
  assert.match(response.toString(), /response.completed/)
  socket.write(turn)
  await once(socket, "end")
  assert.deepEqual(Buffer.concat(received), turn)
})
