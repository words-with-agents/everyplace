import assert from "node:assert/strict"
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { once } from "node:events"
import { createServer, type Server } from "node:http"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { createConnectApp, memoryStore, type ConnectStore } from "../src/app.ts"
import { connectState, startConnect, type ConnectOptions, type Host, type JoinRoom, type Tokens, type WakeResult } from "../src/machine.ts"
import { FEED_PATH, SENT_MS } from "../src/protocol.ts"

const OWNER = "ada"
const logger = { info() {} }

async function until(check: () => unknown, ms = 5000) {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out")
    await sleep(10)
  }
}

/** The app half behind a real HTTP server, as an app would run it. `refuse` answers every request with that status. */
async function serveApp(t: TestContext, { room, refuse, byeMs = 0 }: { room?: string; refuse?: number; byeMs?: number } = {}) {
  const control = { refuse, readsAtBye: -1 }
  const store: ConnectStore = memoryStore()
  const app = createConnectApp({
    store,
    authenticate: (request) => (request.headers.get("authorization") === `Bearer ${OWNER}` ? OWNER : new Response(null, { status: 401 })),
    ...(room ? { channel: { notify() {}, connections: () => 0, room: () => room, close() {} } } : {}),
  })
  const byes: Record<string, unknown>[] = []
  const reads: string[] = []
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    const url = new URL(req.url!, origin)
    if (url.pathname === `${FEED_PATH}/bye`) {
      byes.push(JSON.parse(body || "{}"))
      if (control.readsAtBye < 0) control.readsAtBye = reads.length
      await sleep(byeMs)
    }
    if (url.pathname === FEED_PATH) reads.push(url.search)
    if (control.refuse) return res.writeHead(control.refuse).end()
    const aborted = new AbortController()
    res.on("close", () => aborted.abort())
    const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string>, body: req.method === "GET" ? undefined : body, signal: aborted.signal })
    const route = url.pathname === FEED_PATH ? app.feed : url.pathname === `${FEED_PATH}/ack` ? app.ack : url.pathname === `${FEED_PATH}/bye` ? app.bye : null
    if (!route) return res.writeHead(404).end()
    const response = await route(request)
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const status = async (id: string) => (await store.find(OWNER, { ids: [id] }))[0]?.status
  return { app, store, origin, byes, reads, status, control }
}

const tokens = (origin: string, accessToken = OWNER): Tokens => ({
  origin, resource: `${origin}${FEED_PATH}`, clientId: `client-${origin}`, tokenEndpoint: `${origin}/token`, accessToken, refreshToken: "refresh", expiresAt: Date.now() + 3_600_000,
})

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-connect-machine-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A host with the sessions in `have`, whose wakes are delivered and whose turns end when `end()` runs. */
function fakeHost(have = ["claude:abc"]) {
  const sent: string[] = []
  const turns: (() => void)[] = []
  const host: Host = {
    find: (session) => have.includes(session),
    async send(event, context): Promise<WakeResult> {
      sent.push(event.id)
      const ended = new Promise<boolean>((resolve) => turns.push(() => resolve(true)))
      context.onTurn({ session: event.session! }, ended)
      return { status: "delivered", via: "claude", session: event.session }
    },
    start: async () => ({ status: "failed" }),
    turnEnded: async () => true,
  }
  return { host, sent, end: () => turns.splice(0).forEach((done) => done()) }
}

function run(t: TestContext, dir: string, host: Host, options: Partial<ConnectOptions> = {}) {
  const connect = startConnect({ dir, host, logger, idleMs: 20, gapMs: 5, backoffMs: 20, waitSeconds: 2, ...options })
  t.after(() => connect.stop())
  return connect
}

const comment = (messageId: string, session = "claude:abc") => ({ owner: OWNER, kind: "comment" as const, dropId: "d1", version: 1, messageId, session })

test("an event the app adds reaches the machine, which wakes the session; a reply ends the notice, and so does the turn's end", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const { host, sent, end } = fakeHost()
  run(t, dir, host)
  const replied = await served.app.add(comment("m1"))
  await until(async () => (await served.status(replied!.id)) === "delivered")
  assert.deepEqual(sent, [replied!.id])
  assert.equal(await served.app.replied("m1"), true)
  assert.equal(await served.status(replied!.id), "replied")
  end()

  const ended = await served.app.add(comment("m2"))
  await until(async () => (await served.status(ended!.id)) === "delivered")
  end()
  await until(async () => (await served.status(ended!.id)) === "ended")
})

test("a session this machine doesn't have is acknowledged elsewhere, and is gone once every listener said so", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const { host, sent } = fakeHost([])
  run(t, dir, host)
  const notice = await served.app.add(comment("m1", "codex:other"))
  await until(async () => (await served.status(notice!.id)) === "gone")
  assert.deepEqual(sent, [])
})

test("two connected apps each get their own reader and sign-in, and disconnecting one leaves the other", async (t) => {
  const first = await serveApp(t)
  const second = await serveApp(t)
  const dir = tempDir(t)
  const state = connectState(dir)
  state.save(tokens(first.origin))
  state.save(tokens(second.origin))
  const { host, sent } = fakeHost(["claude:abc", "claude:def"])
  const connect = run(t, dir, host)
  const a = await first.app.add(comment("a1"))
  const b = await second.app.add(comment("b1"))
  await until(() => sent.length === 2)
  assert.deepEqual(new Set(sent), new Set([a!.id, b!.id]))
  assert.deepEqual(connect.status().map((app) => app.origin).sort(), [first.origin, second.origin].sort())

  assert.equal(await connect.disconnect(first.origin), true)
  assert.equal(first.byes.length, 1)
  assert.equal(state.tokens(first.origin), undefined)
  assert.deepEqual(connect.status().map((app) => app.origin), [second.origin])
  const reads = first.reads.length
  const later = await second.app.add(comment("b2", "claude:def"))
  await until(() => sent.includes(later!.id))
  assert.equal(first.reads.length, reads)
})

test("a disconnect whose goodbye is slow does not start a second reader for the app", async (t) => {
  const served = await serveApp(t, { byeMs: 300 })
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const connect = run(t, dir, fakeHost().host)
  await until(() => served.reads.length > 0)
  assert.equal(await connect.disconnect(served.origin), true)
  await sleep(100)
  assert.equal(served.reads.length, served.control.readsAtBye)
  assert.equal(served.byes.length, 1)
})

test("a reader turned on again after it stopped says goodbye when it stops", async (t) => {
  const served = await serveApp(t, { refuse: 403 })
  const dir = tempDir(t)
  const state = connectState(dir)
  state.save(tokens(served.origin))
  const connect = run(t, dir, fakeHost().host)
  await until(() => served.byes.length === 1)
  served.control.refuse = undefined
  const reads = served.reads.length
  connect.set(served.origin, { enabled: true })
  await until(() => served.reads.length > reads)
  await connect.stop()
  assert.equal(served.byes.length, 2)
  assert.equal(served.byes[1].reason, undefined)
})

test("the single connection an older Everyplace saved moves to its app's folder and keeps reading with the same sign-in", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value))
  write("token.json", tokens(served.origin))
  write("feed.json", { enabled: true, startOrigin: served.origin, resolver: ["find-session"] })
  write("status.json", { lastPollAt: "2026-12-01T00:00:00.000Z", error: null })
  write("queue.json", { queue: [], turns: [{ origin: served.origin, id: "old", session: "claude:abc" }, { origin: "https://elsewhere.test", id: "x", session: "claude:x" }] })
  const state = connectState(dir)
  assert.deepEqual(state.status(), [{ origin: served.origin, enabled: true, starts: true, lastPollAt: "2026-12-01T00:00:00.000Z", error: null, stopped: null }])
  for (const name of ["token.json", "status.json", "queue.json"]) assert.equal(existsSync(join(dir, name)), false)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "feed.json"), "utf8")), { resolver: ["find-session"] })
  assert.deepEqual(JSON.parse(readFileSync(join(state.folder(served.origin), "queue.json"), "utf8")).turns.map((turn: { id: string }) => turn.id), ["old"])

  const { host, sent } = fakeHost()
  run(t, dir, host)
  const notice = await served.app.add(comment("m1"))
  await until(() => sent.includes(notice!.id))
})

for (const [status, reason] of [[401, "sign_in"], [403, "not_admin"]] as const) {
  test(`a reader the app answers ${status} stops and says goodbye with ${reason}`, async (t) => {
    const served = await serveApp(t, { refuse: status })
    const dir = tempDir(t)
    const state = connectState(dir)
    state.save({ ...tokens(served.origin), refreshToken: undefined, expiresAt: Date.now() + 3_600_000 })
    run(t, dir, fakeHost().host)
    await until(() => served.byes.length === 1)
    assert.equal(served.byes[0].reason, reason)
    assert.equal(state.status()[0].stopped, reason)
    await sleep(100)
    assert.equal(served.byes.length, 1)
  })
}

test("status says an app is live while its room's socket is connected, and not once it drops or the reader is off", async (t) => {
  const served = await serveApp(t, { room: "owner-room" })
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  let status = "connecting"
  const listeners: ((status: string) => void)[] = []
  const say = (next: string) => {
    status = next
    for (const listener of listeners) listener(next)
  }
  const joinRoom: JoinRoom = () => ({ status: () => status, onStatus: (listener) => listeners.push(listener), onNotice() {}, destroy() {} })
  const connect = run(t, dir, fakeHost().host, { joinRoom })
  await until(() => listeners.length === 1)
  assert.equal(connect.status()[0].live, false)
  say("connected")
  assert.equal(connect.status()[0].live, true)
  say("disconnected")
  assert.equal(connect.status()[0].live, false)
  say("connected")
  assert.equal(connect.set(served.origin, { enabled: false }).enabled, false)
  await until(() => !connect.status()[0].live)
})

test("an app that names no room is long-polled, and one that names a room is joined", async (t) => {
  const plainApp = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(plainApp.origin))
  const joined: string[] = []
  const joinRoom: JoinRoom = ({ room }) => {
    joined.push(room)
    return { status: () => "connecting", onStatus() {}, onNotice() {}, destroy() {} }
  }
  const { host, sent } = fakeHost()
  run(t, dir, host, { joinRoom })
  const notice = await plainApp.app.add(comment("m1"))
  await until(() => sent.includes(notice!.id))
  await until(() => plainApp.reads.length >= 2)
  assert.deepEqual(joined, [])
  assert.match(plainApp.reads[1], /wait=2/)

  const roomApp = await serveApp(t, { room: "owner-room" })
  connectState(dir).save(tokens(roomApp.origin))
  await until(() => joined.length === 1)
  assert.deepEqual(joined, ["owner-room"])
})

test("an older app can still deliver wakes when a machine offers owner/repo", async (t) => {
  const app = createConnectApp({ store: memoryStore(), authenticate: () => OWNER })
  const reads: string[][] = []
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname !== FEED_PATH) return new Response(null, { status: 204 })
    const projects = url.searchParams.getAll("project")
    reads.push(projects)
    if (projects.some((name) => name.includes("/"))) return new Response(null, { status: 400 })
    url.searchParams.delete("repo")
    return app.feed(new Request(url, init))
  })
  const dir = tempDir(t)
  connectState(dir).save(tokens("https://app.test"), { starts: true })
  const { host, sent } = fakeHost()
  const notice = await app.add(comment("m1"))
  run(t, dir, { ...host, projects: () => ["site", "acme/app"] })
  await until(() => reads.length)
  assert.deepEqual(reads[0], ["site"])
  await until(() => sent.includes(notice!.id))
  assert.deepEqual(await app.projects(OWNER), ["site"])
})

test("a machine that may start sessions sends the names of its projects with each read, and one that may not sends none", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  const state = connectState(dir)
  state.save(tokens(served.origin), { starts: true })
  const { host } = fakeHost()
  const names = ["site", "acme/app", "docs", "site", "", "x".repeat(101), "/srv/code/site", "C:\\code\\docs", "~/code", "code/site/app", "line\nbreak", ...Array.from({ length: 40 }, (_, index) => `p${index}`)]
  const connect = run(t, dir, { ...host, projects: () => names })
  await until(() => served.reads.length)
  const expected = ["site", "acme/app", "docs", ...Array.from({ length: 27 }, (_, index) => `p${index}`)]
  assert.deepEqual(await served.app.projects(OWNER), expected)
  connect.set(served.origin, { starts: false })
  const before = served.reads.length
  await until(() => served.reads.length > before)
  assert.deepEqual(new URLSearchParams(served.reads.at(-1)).getAll("project"), [])
  assert.deepEqual(await served.app.projects(OWNER), [])
})

test("with the room open, an idle machine that may start sessions reads again once per recheck, so the app keeps its projects", async (t) => {
  const app = createConnectApp({
    store: memoryStore(),
    authenticate: () => OWNER,
    channel: { notify() {}, connections: () => 0, room: () => "owner-room", close() {} },
  })
  const reads: string[] = []
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname !== FEED_PATH) return new Response(null, { status: 204 })
    reads.push(url.search)
    return app.feed(new Request(url, init))
  })
  const dir = tempDir(t)
  connectState(dir).save(tokens("https://app.test"), { starts: true })
  let clock = Date.now()
  const status = t.mock.fn(() => "connected")
  const joinRoom: JoinRoom = () => ({ status, onStatus() {}, onNotice() {}, destroy() {} })
  run(t, dir, { ...fakeHost().host, projects: () => ["site"] }, { joinRoom, recheckMs: 200, now: () => clock })
  await until(() => status.mock.callCount() > 0)
  for (let count = 1; count <= 3; count++) {
    // Let the reader check the open room twice just before the deadline.
    clock += 199
    const before = status.mock.callCount()
    await until(() => status.mock.callCount() >= before + 2)
    assert.equal(reads.length, count)
    clock++
    await until(() => reads.length > count)
    const atRead = status.mock.callCount()
    await until(() => status.mock.callCount() > atRead)
  }
  assert.equal(reads.length, 4)
  assert.ok(reads.every((read) => read.includes("wait=0")))
  assert.deepEqual(await app.projects(OWNER), ["site"])
})

test("a reader that can join rooms first reads without waiting, so it joins the room the app names at once", async (t) => {
  const served = await serveApp(t, { room: "owner-room" })
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const joined: string[] = []
  const joinRoom: JoinRoom = ({ room }) => {
    joined.push(room)
    return { status: () => "connecting", onStatus() {}, onNotice() {}, destroy() {} }
  }
  const connect = run(t, dir, fakeHost().host, { joinRoom, waitSeconds: 50 })
  await until(() => joined.length === 1, 1000)
  assert.match(served.reads[0], /wait=0/)
  assert.ok(connect.status()[0].lastPollAt)
})

test("an app whose first short read names no room is long-polled after it, not read again without waiting", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const joinRoom: JoinRoom = () => assert.fail("the app named no room")
  run(t, dir, fakeHost().host, { joinRoom, waitSeconds: 1 })
  await until(() => served.reads.length >= 3, 4000)
  assert.match(served.reads[0], /wait=0/)
  assert.ok(served.reads.slice(1).every((read) => read.includes("wait=1")), served.reads.join(" "))
})

test("connectState caches settled apps directory and JSON reads, and invalidates on edits and removals", async (t) => {
  const dir = tempDir(t)
  const state = connectState(dir)
  const origin = "https://cached.example"
  state.save(tokens(origin, "tok-1"), { enabled: true, starts: false })
  writeFileSync(join(state.folder(origin), "status.json"), JSON.stringify({ lastPollAt: "2026-12-20T00:00:00.000Z", error: null, stopped: null }))
  // Wait past the 20 ms racy-mtime window so the first read after this populates settled cache entries.
  await sleep(30)

  const mockReaddir = t.mock.method(fs, "readdirSync")
  const mockReadFile = t.mock.method(fs, "readFileSync")
  syncBuiltinESMExports()
  try {
    // Prime settled cache (1 readdir, 3 file reads: token + settings + status).
    assert.deepEqual(state.origins(), [origin])
    assert.equal(state.tokens(origin)?.accessToken, "tok-1")
    assert.equal(state.status()[0]?.enabled, true)
    const primedReaddirs = mockReaddir.mock.callCount()
    const primedReads = mockReadFile.mock.callCount()
    assert.equal(primedReaddirs, 1)
    assert.equal(primedReads, 3)

    // Subsequent reads with unchanged files hit the settled cache with zero readdir/readFile calls.
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(state.origins(), [origin])
      assert.equal(state.tokens(origin)?.accessToken, "tok-1")
      assert.equal(state.status()[0]?.enabled, true)
    }
    assert.equal(mockReaddir.mock.callCount(), primedReaddirs)
    assert.equal(mockReadFile.mock.callCount(), primedReads)

    // External in-place file edit invalidates the cached JSON immediately.
    writeFileSync(join(state.folder(origin), "settings.json"), JSON.stringify({ enabled: false, starts: true }))
    assert.equal(state.status()[0]?.enabled, false)
    assert.equal(state.status()[0]?.starts, true)
    assert.ok(mockReadFile.mock.callCount() > primedReads)

    // External removal of token.json hides the origin even without removing its directory.
    rmSync(join(state.folder(origin), "token.json"))
    assert.deepEqual(state.origins(), [])
    assert.equal(state.tokens(origin), undefined)
  } finally {
    mockReaddir.mock.restore()
    mockReadFile.mock.restore()
    syncBuiltinESMExports()
  }
})

test("settled event cache deduplicates recent replays and evicts entries past the size cap and TTL", async (t) => {
  let clock = Date.parse("2026-12-20T12:00:00.000Z")
  let cursor = 0
  let pending: Record<string, unknown>[] = []
  const acks: Record<string, unknown>[] = []
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const url = new URL(req.url!, origin)
    if (url.pathname === FEED_PATH) {
      if (!pending.length) return res.writeHead(204).end()
      const batch = pending.splice(0, 200)
      cursor += batch.length
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ events: batch, cursor }))
      return
    }
    if (url.pathname === `${FEED_PATH}/ack`) {
      acks.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ recorded: true, status: "delivered" }))
      return
    }
    res.writeHead(204).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })

  const makeEvent = (seq: number, id: string, session = "claude:abc") => ({
    seq,
    id,
    kind: "comment",
    dropId: `d-${id}`,
    version: 1,
    messageId: `m-${id}`,
    session,
    createdAt: new Date(clock).toISOString(),
  })

  const dir = tempDir(t)
  connectState(dir).save({ ...tokens(origin), expiresAt: clock + 24 * 3_600_000 })
  const sends = new Map<string, number>()
  const host: Host = {
    find: () => true,
    async send(event) {
      sends.set(event.id, (sends.get(event.id) ?? 0) + 1)
      return { status: "delivered", via: "claude", session: event.session }
    },
    start: async () => ({ status: "failed" }),
    turnEnded: async () => true,
  }
  run(t, dir, host, { now: () => clock, idleMs: 10, gapMs: 1 })

  // 1. Recent replay is deduplicated without re-invoking host.send.
  pending.push(makeEvent(1, "evt-keep"))
  await until(() => acks.length === 1)
  pending.push(makeEvent(2, "evt-keep"))
  await until(() => acks.length === 2)
  assert.equal(sends.get("evt-keep"), 1)

  // 2. Advancing clock past 2 * SENT_MS evicts old entries from settled.
  clock += 2 * SENT_MS + 1000
  pending.push(makeEvent(3, "evt-keep"))
  await until(() => acks.length === 3)
  assert.equal(sends.get("evt-keep"), 2)

  // 3. Burst of >2,000 events evicts the oldest entry even within TTL.
  pending.push(makeEvent(4, "evt-oldest"))
  await until(() => acks.length === 4)
  assert.equal(sends.get("evt-oldest"), 1)
  for (let i = 0; i < 2005; i++) pending.push(makeEvent(5 + i, `evt-burst-${i}`, `claude:s-${i % 16}`))
  await until(() => acks.length >= 4 + 2005, 15_000)
  pending.push(makeEvent(2010, "evt-oldest"))
  await until(() => acks.length >= 4 + 2006)
  assert.equal(sends.get("evt-oldest"), 2)
})

test("ready drains and ended turns run with bounded concurrency 6 while keeping per-session order and clean error recovery", async (t) => {
  const origin = "https://app.test"
  const pending: { status: string, id: string, release: () => void }[] = []
  let hold = true
  let failOnceId = ""
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    if (input.pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
    const { id, status } = JSON.parse(String(init.body))
    if (id === failOnceId) {
      failOnceId = ""
      return new Response(null, { status: 500 })
    }
    if (hold) await new Promise<void>((release) => pending.push({ status, id, release }))
    return Response.json({ recorded: true, status })
  })

  const dir = tempDir(t)
  const state = connectState(dir)
  state.save(tokens(origin))
  const nowIso = new Date().toISOString()
  const queueEntries = [
    ...Array.from({ length: 12 }, (_, i) => ({
      event: { seq: i + 1, id: `q-${i}`, kind: "comment", dropId: `d-${i}`, version: 1, messageId: `m-${i}`, session: `claude:s-${i}`, createdAt: nowIso },
      via: "claude",
      session: `claude:s-${i}`,
    })),
    // Second queued wake on session s-0 must stay behind q-0 until q-0's turn ends.
    {
      event: { seq: 13, id: "q-0-second", kind: "comment", dropId: "d-0", version: 1, messageId: "m-0-2", session: "claude:s-0", createdAt: nowIso },
      via: "claude",
      session: "claude:s-0",
    },
  ]
  const endedTurns = Array.from({ length: 12 }, (_, i) => ({ id: `end-${i}`, session: `claude:e-${i}`, ended: true }))
  writeFileSync(join(state.folder(origin), "queue.json"), JSON.stringify({ queue: queueEntries, turns: endedTurns }))

  const sessionEnders = new Map<string, () => void>()
  const sentOrder: string[] = []
  const host: Host = {
    find: () => true,
    async send(event, context): Promise<WakeResult> {
      sentOrder.push(event.id)
      const ended = new Promise<boolean>((resolve) => sessionEnders.set(event.id, () => resolve(true)))
      context.onTurn({ session: event.session! }, ended)
      return { status: "delivered", via: "claude", session: event.session }
    },
    start: async () => ({ status: "failed" }),
    turnEnded: async () => true,
  }

  run(t, dir, host, { idleMs: 10, gapMs: 5, backoffMs: 10 })
  // Hold acknowledgements until all six workers are busy, independent of disk speed.
  for (const status of ["delivered", "ended"]) {
    const ids = new Set<string>()
    for (let wave = 0; wave < 2; wave++) {
      await until(() => pending.length >= 6)
      assert.equal(pending.length, 6)
      for (const ack of pending.splice(0)) {
        assert.equal(ack.status, status)
        ids.add(ack.id)
        ack.release()
      }
    }
    assert.equal(ids.size, 12)
  }
  hold = false
  // q-0-second must not have been delivered while q-0's turn is active.
  assert.equal(sentOrder.includes("q-0-second"), false)

  // Ending q-0 unblocks q-0-second on the next turn.
  sessionEnders.get("q-0")?.()
  await until(() => sentOrder.includes("q-0-second"), 5000)
  assert.ok(sentOrder.indexOf("q-0") < sentOrder.indexOf("q-0-second"))

  // Bad condition: a retryable 500 during a multi-wave drain leaves the other wakes alone and recovers on retry.
  const dir2 = tempDir(t)
  const state2 = connectState(dir2)
  state2.save(tokens(origin))
  failOnceId = "err-1"
  const queueFile = join(state2.folder(origin), "queue.json")
  writeFileSync(
    queueFile,
    JSON.stringify({
      queue: Array.from({ length: 12 }, (_, i) => ({
        event: { seq: i + 1, id: `err-${i}`, kind: "comment", dropId: `de-${i}`, version: 1, messageId: `me-${i}`, session: `claude:es-${i}`, createdAt: nowIso },
        via: "claude",
        session: `claude:es-${i}`,
      })),
      turns: [],
    }),
  )
  const sent2: string[] = []
  const host2: Host = {
    find: () => true,
    async send(event): Promise<WakeResult> {
      sent2.push(event.id)
      return { status: "delivered", via: "claude", session: event.session }
    },
    start: async () => ({ status: "failed" }),
    turnEnded: async () => true,
  }
  run(t, dir2, host2, { idleMs: 10, gapMs: 5, backoffMs: 10 })
  // The last send completes before the drain saves the empty queue.
  await until(() => JSON.parse(readFileSync(queueFile, "utf8")).queue.length === 0)
  assert.equal(sent2.length, 12)
  assert.equal(failOnceId, "")
  assert.equal(new Set(sent2).size, 12)
})

const queued = (id: string, session: string | null, seq = 1) => ({
  seq, id, kind: "comment", dropId: `d-${id}`, version: 1, messageId: `m-${id}`, session, createdAt: new Date().toISOString(),
})

/** An app that offers `events` on every read until each has an acknowledgement, and keeps every acknowledgement it gets. */
function offer(t: TestContext, events: ReturnType<typeof queued>[], onAck: (ack: { id: string; status: string }) => void = () => {}) {
  const acks: { id: string; status: string }[] = []
  const reads: number[] = []
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const { pathname } = new URL(input)
    if (pathname === FEED_PATH) {
      reads.push(Date.now())
      const open = events.filter((event) => !acks.some((ack) => ack.id === event.id))
      return open.length ? Response.json({ events: open, cursor: events.length }) : new Response(null, { status: 204 })
    }
    if (pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
    const ack = JSON.parse(String(init.body))
    onAck(ack)
    acks.push(ack)
    return Response.json({ recorded: true, status: ack.status })
  })
  return { acks, reads }
}

/** Counts the saves of `queue.json`, which fail while `disk.full` is set. */
function watchQueue(t: TestContext) {
  const disk = { full: false, saves: 0, failures: 0, limit: Infinity, statusFailures: 0 }
  const rename = fs.renameSync
  const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (disk.full && to.endsWith("status.json")) {
      disk.statusFailures++
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
    }
    if (to.endsWith("queue.json")) {
      if (disk.full || disk.saves >= disk.limit) {
        disk.failures++
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
      }
      disk.saves++
    }
    rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  return disk
}

/** A folder signed in to `origin` whose `sessions` each have a turn that runs until `finish()`. */
function busySessions(t: TestContext, origin: string, sessions: string[]) {
  const dir = tempDir(t)
  const state = connectState(dir)
  state.save(tokens(origin))
  const file = join(state.folder(origin), "queue.json")
  writeFileSync(file, JSON.stringify({ queue: [], turns: sessions.map((session, index) => ({ id: `turn-${index}`, session, pid: 1 })) }))
  const ended = Promise.withResolvers<boolean>()
  const read = () => JSON.parse(readFileSync(file, "utf8")) as { queue: { event: { id: string }; sending?: boolean }[] }
  return { dir, read, turnEnded: () => ended.promise, finish: () => ended.resolve(true) }
}

test("a backlog of full pages is read without the full gap between pages", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  for (let i = 0; i < 100; i++) await served.app.add(comment(`m${i}`, `claude:s${i % 10}`))
  const sent: string[] = []
  const host: Host = {
    ...fakeHost().host,
    find: () => true,
    async send(event) {
      sent.push(event.id)
      return { status: "delivered", via: "t3", session: event.session }
    },
  }
  run(t, dir, host, { gapMs: 1000 })
  // Five pages take at least four seconds with the full gap between them.
  await until(() => sent.length === 100, 3000)
  assert.equal(new Set(sent).size, 100)
})

test("a full page that repeats without a newer cursor keeps the full gap", async (t) => {
  const reads: number[] = []
  const events = Array.from({ length: 20 }, (_, i) => queued(`same-${i}`, "claude:other", i + 1))
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    const { pathname } = new URL(input)
    if (pathname === `${FEED_PATH}/ack`) return Response.json({ recorded: true, status: "elsewhere" })
    if (pathname !== FEED_PATH) return new Response(null, { status: 204 })
    reads.push(Date.now())
    return Response.json({ events, cursor: 20 })
  })
  const dir = tempDir(t)
  connectState(dir).save(tokens("https://app.test"))
  run(t, dir, fakeHost([]).host, { gapMs: 1000 })
  await until(() => reads.length === 4)
  // Only the first page moved the cursor, so only the second read comes early.
  const gaps = reads.slice(1).map((at, index) => at - reads[index])
  assert.ok(gaps[0] < 500, gaps.join(" "))
  assert.ok(gaps.slice(1).every((gap) => gap >= 500), gaps.join(" "))
})

test("the queue is on disk before the app hears of a wake and before a session gets it, and wakes side by side share one save", async (t) => {
  const origin = "https://app.test"
  const sessions = Array.from({ length: 5 }, (_, i) => `claude:s${i}`)
  const { dir, read, turnEnded, finish } = busySessions(t, origin, sessions)
  const disk = watchQueue(t)
  const atAck: { id: string; status: string; saves: number; onDisk: boolean }[] = []
  const atSend: { id: string; sending?: boolean }[] = []
  offer(t, sessions.map((session, i) => queued(`e${i}`, session, i + 1)), ({ id, status }) => {
    if (id.startsWith("e")) atAck.push({ id, status, saves: disk.saves, onDisk: read().queue.some((entry) => entry.event.id === id) })
  })
  const host: Host = {
    ...fakeHost().host,
    find: () => true,
    turnEnded,
    async send(event) {
      atSend.push({ id: event.id, sending: read().queue.find((entry) => entry.event.id === event.id)?.sending })
      return { status: "delivered", via: "claude", session: event.session }
    },
  }
  run(t, dir, host)
  await until(() => atAck.length === 5)
  assert.deepEqual(atAck, sessions.map((_, i) => ({ id: `e${i}`, status: "queued", saves: 1, onDisk: true })))
  assert.equal(atSend.length, 0)

  finish()
  await until(() => atSend.length === 5)
  assert.deepEqual(atSend.toSorted((a, b) => a.id.localeCompare(b.id)), sessions.map((_, i) => ({ id: `e${i}`, sending: true })))
  await until(() => read().queue.length === 0)
})

test("a wake whose queue can't be saved is not acknowledged until a later save works", async (t) => {
  const origin = "https://app.test"
  const { dir, read, turnEnded } = busySessions(t, origin, ["claude:a", "claude:b"])
  const disk = watchQueue(t)
  disk.limit = 0
  const { acks, reads } = offer(t, [queued("a", "claude:a"), queued("b", "claude:b", 2)])
  const { host, sent } = fakeHost(["claude:a", "claude:b"])
  const connect = run(t, dir, { ...host, turnEnded })
  await until(() => disk.failures >= 3)
  assert.equal(reads.length, 1)
  assert.deepEqual(acks, [])
  assert.deepEqual(sent, [])
  assert.match(connect.status()[0].error!, /ENOSPC/)

  disk.limit = Infinity
  // Recovery flushes queued acknowledgements before the next feed request.
  await until(() => acks.length === 2 && reads.length >= 2)
  assert.deepEqual(acks.map(({ id, status }) => [id, status]).toSorted(), [["a", "queued"], ["b", "queued"]])
  assert.deepEqual(read().queue.map((entry) => entry.event.id).toSorted(), ["a", "b"])
  assert.deepEqual(sent, [])
})

test("a queued wake whose save fails before it goes out is not sent, and goes out once when a later save works", async (t) => {
  const served = await serveApp(t)
  const { dir, read, turnEnded, finish } = busySessions(t, served.origin, ["claude:abc"])
  const disk = watchQueue(t)
  const { host, sent } = fakeHost()
  run(t, dir, { ...host, turnEnded })
  const notice = await served.app.add(comment("m1"))
  await until(async () => (await served.status(notice!.id)) === "queued")
  // Allow the turn completion to save, then fail the pre-send write.
  disk.limit = disk.saves + 1
  finish()
  await until(() => disk.failures >= 3)
  assert.deepEqual(sent, [])
  assert.notEqual(await served.status(notice!.id), "failed")
  assert.deepEqual(read().queue.map((entry) => [entry.event.id, entry.sending]), [[notice!.id, undefined]])

  disk.limit = Infinity
  await until(() => sent.length === 1)
  await until(() => read().queue.length === 0)
  assert.equal(await served.status(notice!.id), "delivered")
  assert.deepEqual(sent, [notice!.id])
})

test("an immediately ended turn shares the pending save and retries a failed write", async (t) => {
  const dir = tempDir(t)
  connectState(dir).save(tokens("https://app.test"))
  const disk = watchQueue(t)
  const store = memoryStore()
  const app = createConnectApp({ store, authenticate: () => OWNER })
  const notice = await app.add(comment("m1"))
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const request = new Request(input, init)
    const { pathname } = new URL(input)
    if (pathname === FEED_PATH) return app.feed(request)
    if (pathname === `${FEED_PATH}/ack`) return app.ack(request)
    return new Response(null, { status: 204 })
  })
  run(t, dir, {
    ...fakeHost().host,
    async send(event, context) {
      disk.full = true
      context.onTurn({ session: event.session! }, Promise.resolve(true))
      return { status: "delivered", via: "claude", session: event.session }
    },
  })
  await until(() => disk.statusFailures >= 2)
  const status = async () => (await store.find(OWNER, { ids: [notice!.id] }))[0]?.status
  assert.equal(await status(), "sent")
  disk.full = false
  await until(async () => (await status()) === "ended")
})

test("a failed save after delivery is retried even when the queue is empty", async (t) => {
  const origin = "https://app.test"
  const { dir, read, turnEnded, finish } = busySessions(t, origin, ["claude:abc"])
  const disk = watchQueue(t)
  const { acks } = offer(t, [queued("a", "claude:abc")])
  const sent: string[] = []
  run(t, dir, {
    ...fakeHost().host,
    turnEnded,
    async send(event) {
      sent.push(event.id)
      disk.full = true
      return { status: "delivered", via: "claude", session: event.session }
    },
  })
  await until(() => acks.length === 1)
  finish()
  await until(() => disk.failures >= 3)
  assert.equal(read().queue[0].sending, true)
  disk.full = false
  await until(() => read().queue.length === 0)
  assert.deepEqual(sent, ["a"])
})

test("a failed queued send corrects the delivery claim after the disk recovers", async (t) => {
  const origin = "https://app.test"
  const { dir, turnEnded, finish } = busySessions(t, origin, ["claude:abc"])
  const disk = watchQueue(t)
  const { acks } = offer(t, [queued("a", "claude:abc")])
  run(t, dir, {
    ...fakeHost().host,
    turnEnded,
    async send() {
      disk.limit = disk.saves
      return { status: "failed" }
    },
  })
  await until(() => acks.length === 1)
  finish()
  await until(() => disk.failures >= 3)
  disk.limit = Infinity
  await until(() => acks.some((ack) => ack.status === "failed"))
  assert.deepEqual(acks.filter((ack) => ack.id === "a").map((ack) => ack.status), ["queued", "delivered", "failed"])
})

test("a restarted reader records the wake before reporting its end", async (t) => {
  const origin = "https://app.test"
  const dir = tempDir(t)
  const state = connectState(dir)
  const login = tokens(origin)
  state.save(login)
  const session = "claude:abc"
  writeFileSync(join(state.folder(origin), "queue.json"), JSON.stringify({
    account: JSON.stringify([origin, login.clientId]),
    pending: [{ id: "a", status: "delivered", session, via: "claude" }],
    turns: [{ id: "a", session, ended: true }],
  }))
  const { acks } = offer(t, [])
  run(t, dir, fakeHost().host)
  await until(() => acks.length === 2)
  assert.deepEqual(acks.map((ack) => ack.status), ["delivered", "ended"])
})

/** Sign-in, folder and `queue.json` of a reader that stopped with `left` still to send. */
function leftover(t: TestContext, origin: string, left: Record<string, unknown>) {
  const dir = tempDir(t)
  const state = connectState(dir)
  const login = tokens(origin)
  state.save(login)
  const file = join(state.folder(origin), "queue.json")
  writeFileSync(file, JSON.stringify({ account: JSON.stringify([origin, login.clientId]), queue: [], turns: [], ...left }))
  return { dir, read: () => JSON.parse(readFileSync(file, "utf8")) as { queue: { event: { id: string } }[]; turns: { id: string }[]; pending?: { id: string }[] } }
}

/** An app that answers every acknowledgement of `bad` with `status` until `heal()`, and offers `events` once each. */
function refusing(t: TestContext, status: number, bad: string[], events: ReturnType<typeof queued>[] = []) {
  const acks: { id: string; status: string; ok: boolean; at: number }[] = []
  const reads: string[] = []
  let refuse = true
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const { pathname, search } = new URL(input)
    if (pathname === FEED_PATH) {
      reads.push(search)
      const page = events.splice(0, 20)
      return page.length ? Response.json({ events: page, cursor: page.at(-1)!.seq }) : new Response(null, { status: 204 })
    }
    if (pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
    const ack = JSON.parse(String(init.body))
    const ok = !(refuse && bad.includes(ack.id))
    acks.push({ id: ack.id, status: ack.status, ok, at: Date.now() })
    return ok ? Response.json({ recorded: true, status: ack.status }) : new Response(null, { status })
  })
  return { acks, reads, events, heal: () => (refuse = false), of: (id: string) => acks.filter((ack) => ack.id === id) }
}

const waitingWake = (id: string, session: string, seq = 1) => ({ event: queued(id, session, seq), via: "claude", session })

for (const [kind, status, left] of [
  ["pending", 500, { pending: [{ id: "bad", status: "delivered" }] }],
  ["queue", 429, { queue: [waitingWake("bad", "claude:bad")] }],
  ["turns", 408, { turns: [{ id: "bad", session: "claude:bad", ended: true }] }],
] as const) {
  test(`a saved ${kind} acknowledgement the app answers ${status} leaves the feed and other wakes alone, and its retries back off`, async (t) => {
    const origin = "https://app.test"
    const { dir, read } = leftover(t, origin, left)
    const app = refusing(t, status, ["bad"], [queued("good", "claude:good", 2)])
    if (kind === "pending") app.events.unshift(queued("bad", "claude:bad", 1))
    const { host, sent } = fakeHost(["claude:good", "claude:bad"])
    const connect = run(t, dir, host, { backoffMs: 40, waitSeconds: 50 })
    await until(() => app.of("good").length === 1)
    await until(() => app.of("bad").length === 4)
    assert.deepEqual(sent, ["good"])
    await until(() => connect.status()[0].error?.includes(`HTTP ${status}`))
    // No read waits while an acknowledgement is refused, and every retry waits twice as long as the one before.
    assert.ok(app.reads.length >= 3 && app.reads.every((search) => search.includes("wait=0")), app.reads.join(" "))
    const gaps = app.of("bad").slice(1).map(({ at }, index) => at - app.of("bad")[index].at)
    assert.ok(gaps.every((gap, index) => gap >= 40 * 2 ** index - 5), gaps.join(" "))

    app.heal()
    await until(() => app.of("bad").some((ack) => ack.ok))
    await until(() => app.reads.at(-1)!.includes("wait=50"))
    assert.deepEqual(sent, kind === "queue" ? ["good", "bad"] : ["good"])
    await until(() => !read().pending && read().queue.length === 0 && (kind !== "turns" || !read().turns.some((turn) => turn.id === "bad")))
  })
}

test("a full page of refused replays leaves newer wakes reachable before retrying", async (t) => {
  const events = Array.from({ length: 20 }, (_, i) => queued(`bad-${i}`, "claude:bad", i + 1))
  const ids = events.map((event) => event.id)
  const { dir } = leftover(t, "https://app.test", { pending: ids.slice(1).map((id) => ({ id, status: "delivered" })) })
  const app = refusing(t, 503, ids, [...events, queued("good", "claude:good", 21)])
  const { host, sent } = fakeHost(["claude:good"])
  run(t, dir, host, { backoffMs: 60_000 })
  await until(() => app.of("good").length === 1)
  assert.deepEqual(sent, ["good"])
  assert.equal(app.of("bad-0")[0].status, "elsewhere")
  assert.equal(app.acks.length, 21)
  assert.equal(app.reads.length, 2)
})

test("a full page of malformed events with refused acknowledgements leaves newer wakes reachable", async (t) => {
  const events = Array.from({ length: 20 }, (_, i) => ({ ...queued(`bad-${i}`, "claude:bad", i + 1), kind: "invalid" }))
  const { dir } = leftover(t, "https://app.test", { pending: [{ id: "bad-1", status: "delivered" }] })
  const app = refusing(t, 503, events.map((event) => event.id), [...events, queued("good", "claude:good", 21)])
  const { host, sent } = fakeHost(["claude:good"])
  run(t, dir, host, { backoffMs: 60_000 })
  await until(() => app.of("good").length === 1)
  assert.deepEqual(sent, ["good"])
  assert.equal(app.of("bad-0")[0].status, "failed")
  assert.deepEqual(app.of("bad-1").map((ack) => ack.status), ["delivered"])
  assert.equal(app.acks.length, 21)
})

test("more refused acknowledgements than are sent side by side don't starve the ones behind them", async (t) => {
  const bad = Array.from({ length: 8 }, (_, i) => `bad-${i}`)
  const good = Array.from({ length: 8 }, (_, i) => `good-${i}`)
  const { dir } = leftover(t, "https://app.test", { pending: [...bad, ...good].map((id) => ({ id, status: "delivered" })) })
  const app = refusing(t, 503, bad)
  run(t, dir, fakeHost().host, { backoffMs: 60_000 })
  await until(() => app.reads.length === 1)
  assert.deepEqual(app.acks.filter((ack) => ack.ok).map((ack) => ack.id).toSorted(), good)
  assert.equal(app.acks.length, 16)
})

test("an ended turn waits while the app refuses the acknowledgement of the same wake, and other ended turns don't", async (t) => {
  const { dir } = leftover(t, "https://app.test", {
    pending: [{ id: "a", status: "delivered", session: "claude:a", via: "claude" }],
    turns: [{ id: "a", session: "claude:a", ended: true }, { id: "b", session: "claude:b", ended: true }],
  })
  const app = refusing(t, 500, ["a"])
  run(t, dir, fakeHost().host)
  await until(() => app.of("a").length >= 3)
  assert.deepEqual(app.of("b").map((ack) => ack.status), ["ended"])
  assert.ok(app.of("a").every((ack) => ack.status === "delivered"))
  app.heal()
  await until(() => app.of("a").some((ack) => ack.status === "ended"))
  assert.deepEqual(app.of("a").filter((ack) => ack.ok).map((ack) => ack.status), ["delivered", "ended"])
})

test("a comment routed by reuse waits behind a refused queued wake", async (t) => {
  const session = "claude:abc"
  const { dir } = leftover(t, "https://app.test", { queue: [waitingWake("first", session)] })
  const app = refusing(t, 500, ["first"], [queued("second", null, 2)])
  const { host, sent } = fakeHost()
  run(t, dir, {
    ...host,
    async send(event, context) {
      if (!event.session && context.busy(session)) return { status: "queued", via: "claude", session }
      return host.send({ ...event, session }, context)
    },
  })
  await until(() => app.of("second").length === 1)
  assert.deepEqual(app.of("second").map((ack) => ack.status), ["queued"])
  assert.deepEqual(sent, [])
})

test("a failed queue save preserves a concurrent permission failure", async (t) => {
  const pending = ["first", "second"].map((id) => ({ id, status: "failed" }))
  const { dir } = leftover(t, "https://app.test", { pending })
  const disk = watchQueue(t)
  disk.limit = 0
  refusing(t, 403, ["first"])
  const connect = run(t, dir, fakeHost().host, { backoffMs: 60_000 })
  await until(() => connect.status()[0].error)
  assert.ok(disk.failures > 0)
  assert.equal(connect.status()[0].stopped, "not_admin")
})

test("a new wake goes behind one of its session that the app won't let go yet", async (t) => {
  const { dir } = leftover(t, "https://app.test", { queue: [waitingWake("first", "claude:abc")] })
  const app = refusing(t, 500, ["first"], [queued("second", "claude:abc", 2)])
  const { host, sent, end } = fakeHost()
  run(t, dir, host)
  await until(() => app.of("second").length === 1)
  await until(() => app.of("first").length >= 3)
  assert.deepEqual(app.of("second").map((ack) => ack.status), ["queued"])
  assert.deepEqual(sent, [])
  app.heal()
  await until(() => sent.length === 1)
  end()
  await until(() => sent.length === 2)
  assert.deepEqual(sent, ["first", "second"])
})

test("a fresh queued wake waits for its refused acknowledgement even after the session frees up", async (t) => {
  const { dir, turnEnded, finish } = busySessions(t, "https://app.test", ["claude:abc"])
  const app = refusing(t, 429, ["a"], [queued("a", "claude:abc")])
  const { host, sent } = fakeHost()
  run(t, dir, { ...host, turnEnded })
  await until(() => app.of("a").length === 1)
  finish()
  await until(() => app.of("a").length >= 3)
  assert.ok(app.of("a").every((ack) => ack.status === "queued"))
  app.heal()
  await until(() => sent.length === 1)
  assert.deepEqual(app.of("a").filter((ack) => ack.ok).map((ack) => ack.status), ["queued", "delivered"])
})

test("a queued wake with an older acknowledgement the app refuses isn't claimed before the app records it", async (t) => {
  const { dir } = leftover(t, "https://app.test", {
    queue: [waitingWake("a", "claude:abc")],
    pending: [{ id: "a", status: "queued", session: "claude:abc", via: "claude" }],
  })
  const app = refusing(t, 500, ["a"])
  const { host, sent } = fakeHost()
  run(t, dir, host)
  await until(() => app.of("a").length >= 3)
  assert.ok(app.of("a").every((ack) => ack.status === "queued"))
  app.heal()
  await until(() => sent.length === 1)
  assert.deepEqual(app.of("a").filter((ack) => ack.ok).map((ack) => ack.status), ["queued", "delivered"])
})

test("a turn that ends during a long poll is reported at once, and the same poll still brings the next wake", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const { host, sent, end } = fakeHost()
  run(t, dir, host, { waitSeconds: 50 })
  for (let round = 1; round <= 5; round++) {
    const notice = await served.app.add(comment(`m${round}`))
    await until(async () => (await served.status(notice!.id)) === "delivered")
    assert.equal(sent.length, round)
    await until(() => served.reads.length === round + 1)
    end()
    await until(async () => (await served.status(notice!.id)) === "ended")
    // The poll that was open when the turn ended is still the last one.
    assert.equal(served.reads.length, round + 1)
  }
})

test("a turn that ends while another end is on its way is reported during the long poll that follows", async (t) => {
  const origin = "https://app.test"
  const { dir } = leftover(t, origin, { turns: [{ id: "a", session: "claude:a", ended: true }, { id: "b", session: "claude:b", pid: 1 }] })
  const acks: string[] = []
  const reads: string[] = []
  const ended = Promise.withResolvers<boolean>()
  const answer = Promise.withResolvers<void>()
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const { pathname, search } = new URL(input)
    if (pathname === FEED_PATH) {
      reads.push(search)
      return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
    }
    if (pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
    acks.push(JSON.parse(String(init.body)).id)
    if (acks.length === 1) await answer.promise
    return Response.json({ recorded: true, status: "ended" })
  })
  run(t, dir, { ...fakeHost().host, turnEnded: () => ended.promise })
  await until(() => acks.length === 1)
  ended.resolve(true)
  // Long enough for the end to be saved before the first one is answered.
  await sleep(50)
  assert.deepEqual([acks, reads], [["a"], []])
  answer.resolve()
  await until(() => acks.length === 2)
  assert.deepEqual([acks, reads.length], [["a", "b"], 1])
})

test("the next read waits for an end that was still on its way when the long poll returned", async (t) => {
  const served = await serveApp(t)
  const dir = tempDir(t)
  connectState(dir).save(tokens(served.origin))
  const { host, end } = fakeHost(["claude:a", "claude:b"])
  const real = globalThis.fetch
  const answer = Promise.withResolvers<void>()
  const ends: string[] = []
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const ack = new URL(input).pathname === `${FEED_PATH}/ack` ? JSON.parse(String(init.body)) : undefined
    if (ack?.status === "ended") {
      ends.push(ack.id)
      await answer.promise
    }
    return real(input, init)
  })
  run(t, dir, host, { waitSeconds: 50 })
  const first = await served.app.add(comment("m1", "claude:a"))
  await until(async () => (await served.status(first!.id)) === "delivered")
  await until(() => served.reads.length === 2)
  end()
  await until(() => ends.length === 1)
  // The slow end doesn't hold up the wake the poll brings.
  const second = await served.app.add(comment("m2", "claude:b"))
  await until(async () => (await served.status(second!.id)) === "delivered")
  await sleep(50)
  assert.equal(served.reads.length, 2)
  answer.resolve()
  await until(() => served.reads.length === 3)
  assert.equal(await served.status(first!.id), "ended")
  assert.deepEqual(ends, [first!.id])
})

test("a second end during a poll does not retry a refused end", async (t) => {
  const turns = ["a", "b"].map((id) => ({ id, session: `claude:${id}`, pid: 1 }))
  const { dir } = leftover(t, "https://app.test", { turns })
  const a = Promise.withResolvers<boolean>()
  const b = Promise.withResolvers<boolean>()
  const acks: string[] = []
  let polling = false
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const { pathname } = new URL(input)
    if (pathname === FEED_PATH) {
      polling = true
      return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
    }
    if (pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
    const { id } = JSON.parse(String(init.body))
    acks.push(id)
    return new Response(null, { status: id === "a" ? 429 : 204 })
  })
  run(t, dir, { ...fakeHost().host, turnEnded: (turn) => turn.session === "claude:a" ? a.promise : b.promise })
  await until(() => polling)
  a.resolve(true)
  await until(() => acks.includes("a"))
  b.resolve(true)
  await until(() => acks.includes("b"))
  assert.deepEqual(acks, ["a", "b"])
})

test("a reconnect leaves a zero-wait read after a refusal intact", async (t) => {
  const { dir } = leftover(t, "https://app.test", { pending: [{ id: "bad", status: "delivered" }] })
  let roomStatus = "connecting"
  let changed: (status: string) => void
  const joinRoom: JoinRoom = () => ({
    status: () => roomStatus,
    onStatus(listener) { changed = listener },
    onNotice() {},
    destroy() {},
  })
  let reads = 0
  let aborted: boolean | undefined
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    if (input.pathname === FEED_PATH) {
      if (++reads === 2) {
        changed(roomStatus = "connected")
        aborted = init.signal!.aborted
      }
      return new Response(null, { status: 204, headers: { "agent-feed-room": "room" } })
    }
    return new Response(null, { status: 429 })
  })
  run(t, dir, fakeHost().host, { joinRoom })
  await until(() => aborted !== undefined)
  assert.equal(aborted, false)
})

for (const status of [403, 429, "offline"] as const) {
  test(`an ended turn answered ${status} during a poll still ${status === 403 ? "stops the reader" : "backs off across a room reconnect"}`, async (t) => {
    const turns = [{ id: "a", session: "claude:a", pid: 1 }]
    if (status === 403) turns.push({ id: "b", session: "claude:b", pid: 2 })
    const { dir } = leftover(t, "https://app.test", { turns })
    const ended = Promise.withResolvers<boolean>()
    const answer = Promise.withResolvers<Response>()
    let roomStatus = "connecting"
    let changed: (status: string) => void
    const joinRoom: JoinRoom = () => ({
      status: () => roomStatus,
      onStatus(listener) { changed = listener },
      onNotice() {},
      destroy() {},
    })
    let reads = 0
    let ends = 0
    t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
      if (input.pathname === FEED_PATH) {
        if (++reads === 1) return new Response(null, { status: 204, headers: { "agent-feed-room": "room" } })
        return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))
      }
      if (input.pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
      ends++
      if (status === 403 && ends === 1) throw new TypeError("offline")
      return answer.promise
    })
    const connect = run(t, dir, { ...fakeHost().host, turnEnded: () => ended.promise }, { joinRoom, backoffMs: 60_000 })
    await until(() => reads === 2)
    ended.resolve(true)
    await until(() => ends === turns.length)
    if (status !== 403) changed!(roomStatus = "connected")
    if (status === "offline") answer.reject(new TypeError("offline"))
    else answer.resolve(new Response(null, { status }))
    await until(() => status === 403 ? connect.status()[0].stopped === "not_admin" : connect.status()[0].error?.includes(status === "offline" ? "network error" : "429"))
    assert.equal(ends, turns.length)
    assert.equal(reads, 2)
  })
}

test("a refused wake acknowledgement leaves the rest of its session in order on the same page", async (t) => {
  const { dir } = leftover(t, "https://app.test", {})
  const app = refusing(t, 429, ["first"], [queued("first", "claude:abc", 1), queued("second", "claude:abc", 2)])
  const { host, sent } = fakeHost()
  const connect = run(t, dir, host, { backoffMs: 60_000 })
  await until(() => connect.status()[0].error?.includes("429"))
  assert.deepEqual(sent, ["first"])
  assert.deepEqual(app.of("second").map((ack) => ack.status), ["queued"])
})

test("a network error in one session can't hide a concurrent permission failure on the page", async (t) => {
  const { dir } = leftover(t, "https://app.test", {})
  const events = [queued("first", "claude:a", 1), queued("second", "claude:b", 2)]
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    if (input.pathname === FEED_PATH) return Response.json({ events, cursor: 2 })
    if (input.pathname !== `${FEED_PATH}/ack`) return new Response(null, { status: 204 })
    if (JSON.parse(String(init.body)).id === "first") throw new TypeError("offline")
    return new Response(null, { status: 403 })
  })
  const connect = run(t, dir, fakeHost(["claude:a", "claude:b"]).host, { backoffMs: 60_000 })
  await until(() => connect.status()[0].stopped === "not_admin")
})
