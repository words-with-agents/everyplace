import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { connectState, joinRoom, startConnect } from "../cli/src/connect.mjs"
import { connectDir } from "../cli/src/connect-host.mjs"
import { cli, fixtures, freePort } from "./link-fixtures.mjs"

const ACCESS = "access-secret-one"
const ROOM = "owner-1"
const LONG_POLL_MS = 200

// A busy computer stalls a test for hundreds of milliseconds at a time. So a test waits for what it expects, and
// where the reader acts on a deadline it gives the reader `clock()` and moves the time itself.
async function until(check, ms = 10_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out")
    await sleep(10)
  }
}

const varuint = n => {
  const bytes = []
  for (; n >= 0x80; n = Math.floor(n / 128)) bytes.push((n & 0x7f) | 0x80)
  return [...bytes, n]
}
// A ViteHub Realtime notice: a request message (6) whose JSON says it is a notice, in one binary frame.
function noticeFrame(body) {
  const json = Buffer.from(JSON.stringify({ kind: "notice", body }))
  const payload = Buffer.concat([Buffer.from([...varuint(6), ...varuint(json.length)]), json])
  return Buffer.concat([Buffer.from([0x82, payload.length]), payload])
}

/**
 * A Drop on loopback whose feed names `room`, or none like a Drop from before rooms or without realtime. A read
 * with `wait` above 0 holds for 200 ms and answers 204 unless `feed` has an answer. `refuse(n)` turns the next
 * `n` socket handshakes away, `cut()` closes the open sockets, `notify()` sends each one a notice.
 */
async function fakeDrop(t, { room } = {}) {
  const reads = []
  const acks = []
  const joins = []
  const feed = []
  const sockets = new Set()
  let refused = 0
  const server = createServer((req, res) => {
    let text = ""
    req.on("data", chunk => { text += chunk })
    req.on("end", async () => {
      const url = new URL(req.url, "http://drop")
      const headers = { "content-type": "application/json", ...(room && { "agent-feed-room": room }) }
      let answer = [404, { error: "not found" }]
      if (url.pathname === "/api/agent/feed") {
        reads.push({ at: Date.now(), wait: url.searchParams.get("wait") })
        answer = feed.shift() ?? (url.searchParams.get("wait") !== "0" && await sleep(LONG_POLL_MS), [204])
      } else if (url.pathname === "/api/agent/feed/ack") {
        acks.push(JSON.parse(text))
        answer = [200, { recorded: true }]
      } else if (url.pathname === "/api/agent/feed/bye") {
        answer = [200, { offline: true }]
      }
      const [status, body] = answer
      res.writeHead(status, headers).end(body === undefined ? undefined : JSON.stringify(body))
    })
  })
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://drop")
    joins.push({ at: Date.now(), reads: reads.length, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization })
    socket.on("error", () => {})
    if (!room || refused > 0) {
      refused--
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
      return
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const cut = () => {
    for (const socket of sockets) socket.destroy()
  }
  t.after(() => new Promise(resolve => {
    cut()
    server.closeAllConnections()
    server.close(resolve)
  }))
  return {
    origin: `http://127.0.0.1:${server.address().port}`, reads, acks, joins, feed, sockets, cut,
    refuse: n => { refused = n },
    notify: body => {
      for (const socket of sockets) socket.write(noticeFrame(body))
    },
  }
}

const signIn = (dir, site) => connectState(dir).save({
  origin: site.origin, resource: `${site.origin}/api/agent/feed`, clientId: "client-1", tokenEndpoint: `${site.origin}/token`,
  accessToken: ACCESS, refreshToken: "refresh-secret-one", expiresAt: Date.now() + 3600_000,
})

/** A reader for `site` that joins rooms through ViteHub Realtime, as link serve runs it, stopped when the test ends. */
async function reader(t, site, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-connect-room-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  signIn(dir, site)
  const logs = []
  const delivered = []
  const send = async event => {
    delivered.push(event.id)
    return options.handle?.(event) ?? { status: "delivered", via: "t3", session: "t3:thr" }
  }
  const host = { find: async () => true, send, start: async () => ({ status: "failed" }), turnEnded: async () => true }
  const { handle: _handle, ...timings } = options
  const feed = startConnect({
    dir, host, joinRoom, label: "test-machine", logger: { info: entry => logs.push(entry) },
    idleMs: 20, gapMs: 10, backoffMs: 100, ...timings,
  })
  t.after(() => feed.stop())
  /** When the reader last finished a read, by its own clock. */
  const lastRead = () => connectState(dir).status()[0]?.lastPollAt
  return { feed, logs, delivered, lastRead }
}

/** A clock for the reader's deadlines that only moves when the test says so. */
function clock() {
  let at = Date.now()
  return { now: () => at, pass: ms => { at += ms } }
}

const event = (seq, id) => ({ seq, id, kind: "comment", dropId: "drop-1", version: 2, messageId: "m1", session: "t3:thr", createdAt: new Date().toISOString() })
const page = (...events) => [200, { events, cursor: events.at(-1).seq }]
const readsSince = (site, at) => site.reads.filter(read => read.at >= at)

async function settled(site) {
  // The read the open socket brings, not the one before it that asked for the room.
  await until(() => site.sockets.size === 1 && site.reads.slice(site.joins.at(-1).reads).some(read => read.wait === "0"))
  await sleep(LONG_POLL_MS + 50)
}

describe("connect-room", { concurrency: 6 }, () => {
test("with the room open, an idle computer reads nothing before its once-a-minute recheck, and a notice brings one short read and its acknowledgement", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  await reader(t, site)
  await settled(site)
  const [join] = site.joins
  assert.equal(join.path, `/_vitehub/realtime/agent/${ROOM}`)
  assert.equal(join.auth, `Bearer ${ACCESS}`)
  assert.deepEqual(Object.keys(join.query).sort(), ["id", "machine", "notices"])
  assert.equal(join.query.machine, "test-machine")

  const idleFrom = Date.now()
  await sleep(400)
  // The recheck that keeps Drop's listener row, with its starts and projects, comes 61 s after the last read.
  assert.deepEqual(readsSince(site, idleFrom), [], "connected and idle")

  site.feed.push(page(event(1, "e1")))
  const notified = Date.now()
  site.notify({ type: "feed" })
  await until(() => site.acks.length === 1)
  await sleep(100)
  assert.deepEqual(readsSince(site, notified).map(read => read.wait), ["0"])
  assert.equal(site.acks[0].id, "e1")
  assert.equal(site.joins.length, 1)
})

test("while the socket is down the computer long-polls, then reconnects with backoff and reads once", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  await reader(t, site)
  await settled(site)
  site.refuse(1)
  const cutAt = Date.now()
  site.cut()
  await until(() => site.joins.length === 3 && site.sockets.size === 1)
  const [, refused, back] = site.joins
  assert.ok(back.at - refused.at >= 150, `waited ${back.at - refused.at} ms before trying again`)
  assert.ok(readsSince(site, cutAt).some(read => read.wait === "50"), "long-polls while the socket is down")
  await until(() => readsSince(site, back.at).some(read => read.wait === "0"))
  await sleep(LONG_POLL_MS + 50)
  const idleFrom = Date.now()
  await sleep(300)
  assert.deepEqual(readsSince(site, idleFrom), [], "connected again and idle")
})

test("a Drop that names no room, such as one without realtime or from before rooms, long-polls after the first room probe", async t => {
  const site = await fakeDrop(t)
  await reader(t, site)
  await until(() => site.reads.length >= 3)
  assert.deepEqual(site.joins, [])
  assert.equal(site.reads[0].wait, "0")
  assert.ok(site.reads.slice(1).every(read => read.wait === "50"))
})

test("a room that refuses the socket three times is left alone for a while, and the computer long-polls", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  site.refuse(Infinity)
  const time = clock()
  const { logs } = await reader(t, site, { roomRestMs: 800, now: time.now })
  await until(() => logs.some(entry => entry.connect.event === "room_failed"))
  await until(() => site.reads.length > 1)
  time.pass(799)
  await sleep(400)
  assert.equal(site.joins.length, 3)
  assert.equal(site.reads[0].wait, "0")
  assert.ok(site.reads.slice(1).every(read => read.wait === "50"))
  time.pass(1)
  await until(() => site.joins.length > 3)
})

test("with the room open, an event that got no acknowledgement is read again once Drop sends it again", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  const time = clock()
  const { delivered } = await reader(t, site, { recheckMs: 300, now: time.now, handle: () => ({ status: "failed" }) })
  await settled(site)
  site.feed.push(page(event(1, "e1")))
  site.notify({ type: "feed" })
  await until(() => delivered.length === 1)
  site.feed.push(page(event(1, "e1")))
  time.pass(299)
  await sleep(100)
  assert.deepEqual(delivered, ["e1"], "not read again before Drop sends it again")
  time.pass(1)
  await until(() => delivered.length === 2)
  assert.deepEqual(site.acks, [])
})

test("with the room open, a failed read is tried again without another notice", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  const { delivered } = await reader(t, site)
  await settled(site)
  site.feed.push([500, { error: "down" }], page(event(1, "e1")))
  site.notify({ type: "feed" })
  await until(() => site.acks.length === 1, 8000)
  assert.deepEqual(delivered, ["e1"])
})

test("with the room open, an empty read doesn't cancel the read for an event Drop will send again", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  const time = clock()
  const { delivered, lastRead } = await reader(t, site, { recheckMs: 600, now: time.now, handle: () => ({ status: "failed" }) })
  await settled(site)
  site.feed.push(page(event(1, "e1")))
  site.notify({ type: "feed" })
  await until(() => delivered.length === 1)
  time.pass(300)
  site.notify({ type: "feed" })
  await until(() => lastRead() === new Date(time.now()).toISOString())
  site.feed.push(page(event(1, "e1")))
  time.pass(299)
  await sleep(100)
  assert.deepEqual(delivered, ["e1"], "not read again before Drop sends it again")
  // The empty read came halfway. A reader that counted from it, or dropped the recheck, would not read now.
  time.pass(1)
  await until(() => delivered.length === 2)
})

test("link serve exits soon after SIGTERM with the room open, though the app never answers the socket's close", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  const root = mkdtempSync(join(tmpdir(), "everyplace-connect-room-serve-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  signIn(connectDir(where), site)
  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--port", String(await freePort()), "--connect-port", "0"], { env, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.exitCode === null && child.kill("SIGKILL"))
  let stdout = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  await until(() => stdout.includes("Serving agent sessions at") && site.sockets.size === 1, 15_000)
  const exited = once(child, "exit")
  const termAt = Date.now()
  child.kill("SIGTERM")
  const [code] = await Promise.race([exited, sleep(5000).then(() => ["still running"])])
  assert.equal(code, 0)
  assert.ok(Date.now() - termAt < 2000, `exited ${Date.now() - termAt} ms after SIGTERM`)
})
})

test("with the room open, a burst of notices is read once, not once for each", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  await reader(t, site, { gapMs: 300 })
  await settled(site)
  const burstAt = Date.now()
  for (let i = 0; i < 10; i++) {
    site.notify({ type: "feed" })
    await sleep(5)
  }
  await sleep(700)
  assert.ok(readsSince(site, burstAt).length <= 2, `${readsSince(site, burstAt).length} reads`)
})

test("with the room open, a notice right after a turn is read at once, not after the gap between polls", async t => {
  const site = await fakeDrop(t, { room: ROOM })
  await reader(t, site, { gapMs: 1000 })
  await settled(site)
  site.feed.push(page(event(1, "e1")))
  site.notify({ type: "feed" })
  await until(() => site.acks.length === 1)
  site.feed.push(page(event(2, "e2")))
  const noticeAt = Date.now()
  site.notify({ type: "feed" })
  await until(() => site.acks.length === 2)
  const read = readsSince(site, noticeAt)[0]
  // Half the gap: a reader that waited it out would take a second.
  assert.ok(read.at - noticeAt < 500, `read ${read.at - noticeAt} ms after the notice`)
})
