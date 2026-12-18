// Send-to-ack latency of the Drop feed reader, on loopback: a fake Drop (feed, ack, room socket) and a deliverer
// that takes a fixed time. Each of 20 sends is created, announced by a room notice, delivered, and acknowledged;
// the latency is event creation to the acknowledgement reaching Drop. Run: node scripts/bench-drop-send.mjs
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { drop, startDropFeed } from "../cli/src/drop-feed.mjs"
import { saveTokens } from "../cli/src/drop-oauth.mjs"

const SENDS = 20
const DELIVER_MS = 50
// Gaps between sends: several land right after an earlier turn, inside the reader's 1 s gap, none while the same session is still being woken.
const SPACING_MS = [300, 150, 700, 160, 450, 200, 1200, 170, 350, 180]
const ROOM = "owner-1"

const varuint = n => {
  const bytes = []
  for (; n >= 0x80; n = Math.floor(n / 128)) bytes.push((n & 0x7f) | 0x80)
  return [...bytes, n]
}
function noticeFrame(body) {
  const json = Buffer.from(JSON.stringify({ kind: "notice", body }))
  const payload = Buffer.concat([Buffer.from([...varuint(6), ...varuint(json.length)]), json])
  return Buffer.concat([Buffer.from([0x82, payload.length]), payload])
}

const feed = []
const sockets = new Set()
const ackedAt = new Map()
const server = createServer((req, res) => {
  let text = ""
  req.on("data", chunk => { text += chunk })
  req.on("end", () => {
    const url = new URL(req.url, "http://drop")
    const headers = { "content-type": "application/json", "agent-feed-room": ROOM }
    if (url.pathname === "/api/agent/feed") {
      const events = feed.splice(0)
      if (!events.length) return res.writeHead(204, headers).end()
      return res.writeHead(200, headers).end(JSON.stringify({ events, cursor: events.at(-1).seq }))
    }
    if (url.pathname === "/api/agent/feed/ack") ackedAt.set(JSON.parse(text).id, performance.now())
    res.writeHead(200, headers).end(JSON.stringify({ recorded: true }))
  })
})
server.on("upgrade", (req, socket) => {
  socket.on("error", () => {})
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  sockets.add(socket)
  socket.on("close", () => sockets.delete(socket))
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
const origin = `http://127.0.0.1:${server.address().port}`

const root = mkdtempSync(join(tmpdir(), "everyplace-bench-drop-"))
const where = { data: join(root, "data") }
saveTokens(where, { origin, resource: `${origin}/api/agent/feed`, clientId: "client-1", tokenEndpoint: `${origin}/token`, accessToken: "access-bench", refreshToken: "refresh-bench", expiresAt: Date.now() + 3600_000 })
await drop(["enable"], { where, log: () => {} })

const reader = startDropFeed({
  where, machine: "bench", thumbprint: "bench-thumbprint", logger: { info: () => {} },
  handlers: { comment: async () => (await sleep(DELIVER_MS), { status: "delivered", via: "t3", session: "t3:bench" }) },
})
// Let the socket open and the first reads settle, so every send meets a connected, idle reader.
while (!sockets.size) await sleep(10)
await sleep(1500)

const lag = monitorEventLoopDelay({ resolution: 1 })
lag.enable()
const createdAt = new Map()
for (let i = 1; i <= SENDS; i++) {
  const id = `e${i}`
  createdAt.set(id, performance.now())
  feed.push({ seq: i, id, kind: "comment", dropId: "drop-1", version: 2, messageId: `m${i}`, session: "t3:bench", createdAt: new Date().toISOString() })
  for (const socket of sockets) socket.write(noticeFrame({ type: "feed" }))
  await sleep(SPACING_MS[(i - 1) % SPACING_MS.length])
}
while (ackedAt.size < SENDS) await sleep(20)
lag.disable()

const latencies = [...createdAt].map(([id, at]) => ackedAt.get(id) - at).sort((a, b) => a - b)
const at = p => Math.round(latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)])
const result = { sends: SENDS, deliverMs: DELIVER_MS, p50: at(0.5), p95: at(0.95), max: Math.round(latencies.at(-1)), eventLoopLagMaxMs: Math.round(lag.max / 1e6) }
console.log(JSON.stringify(result))
console.log(`send to ack over ${SENDS} sends (deliverer ${DELIVER_MS} ms): p50 ${result.p50} ms, p95 ${result.p95} ms, max ${result.max} ms, event loop lag max ${result.eventLoopLagMaxMs} ms`)

await reader.stop()
for (const socket of sockets) socket.destroy()
server.closeAllConnections()
server.close()
rmSync(root, { recursive: true, force: true })
