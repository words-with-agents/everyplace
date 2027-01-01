import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer, request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { link, linkHost, startLink } from "../cli/src/link.mjs"
import { fixtures } from "./link-fixtures.mjs"

const siteOrigin = "https://everyplace.test"
const UNREADABLE = /link serve sent an answer that could not be read/
const STUCK = /link serve did not answer in 40 seconds/

/** A `link serve` that answers its control socket with `reply`, on a clock that runs 40 times faster. */
async function serving(t, reply) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-control-"))
  mkdirSync(join(root, "link"))
  const socket = join(root, "link", "control.sock")
  const server = createServer(reply)
  await new Promise(resolve => server.listen(socket, resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const { timeout } = AbortSignal
  t.mock.method(AbortSignal, "timeout", ms => timeout.call(AbortSignal, ms / 40))
  const lines = []
  const where = { data: root, home: root, config: join(root, "config.json"), sessionPolicyKnown: true }
  return { socket, lines, options: { where, env: {}, siteOrigin, log: line => lines.push(line) } }
}

for (const [name, reply] of [
  ["never answers", () => {}],
  ["stops in the middle of an answer", (req, res) => { res.write("{") }],
]) {
  test(`a link serve that ${name} ends the command and leaves sync --watch running`, { timeout: 20_000 }, async t => {
    const { socket, lines, options } = await serving(t, reply)
    await Promise.all([
      assert.rejects(link(["list"], options), STUCK),
      assert.rejects(link(["tunnel", "release"], options), STUCK),
      linkHost(options).tick(),
    ])
    assert.equal(lines.length, 1)
    assert.match(lines[0], STUCK)
    assert.ok(existsSync(socket), "the running serve keeps its socket")
  })
}

test("a link serve that a slow command holds for 30 seconds still answers", async t => {
  const { lines, options } = await serving(t, (req, res) => {
    setTimeout(() => res.end(JSON.stringify({ grants: [], sessions: [] })), 30_000 / 40)
  })
  assert.equal(await link(["list"], options), 0)
  assert.deepEqual(lines, ["No paired devices."])
})

/** Writes `text` so that every multi-byte character is cut in the middle. */
async function writeInBytes(stream, text) {
  for (const byte of Buffer.from(text)) await new Promise(resolve => stream.write(Buffer.of(byte), () => setImmediate(resolve)))
  stream.end()
}

for (const [name, status, body] of [
  ["an empty answer", 200, ""],
  ["an HTML page", 502, "<html><body>Bad gateway</body></html>"],
  ["null", 200, "null"],
  ["null as a refusal", 400, "null"],
  ["a list", 200, "[]"],
]) {
  test(`a link serve that sends ${name} ends the command and keeps its socket`, { timeout: 20_000 }, async t => {
    const { socket, lines, options } = await serving(t, (req, res) => { res.writeHead(status).end(body) })
    await assert.rejects(link(["list"], options), UNREADABLE)
    await assert.rejects(link(["tunnel", "release"], options), UNREADABLE)
    await assert.rejects(startLink({ ...options, logger: { info() {}, warn() {} }, port: 0, tailscale: false }), UNREADABLE)
    await linkHost(options).tick()
    assert.equal(lines.length, 1)
    assert.match(lines[0], UNREADABLE)
    assert.ok(existsSync(socket), "the running serve keeps its socket")
  })
}

for (const [name, reply, error] of [
  ["refuses the request", (req, res) => { res.writeHead(400).end(JSON.stringify({ error: "The pairing store is damaged." })) }, /pairing store is damaged/],
  ["hangs up", req => { req.socket.destroy() }, { code: "ECONNRESET" }],
]) {
  test(`a second link serve leaves the socket of one that ${name}`, { timeout: 20_000 }, async t => {
    const { socket, options } = await serving(t, reply)
    await assert.rejects(startLink({ ...options, logger: { info() {}, warn() {} }, port: 0, tailscale: false }), error)
    assert.ok(existsSync(socket), "the running serve keeps its socket")
  })
}

test("a device label arrives whole when its characters are split between chunks", { timeout: 20_000 }, async t => {
  const label = "café 日本 📱"
  const { lines, options } = await serving(t, (req, res) => {
    writeInBytes(res, JSON.stringify({ grants: [], sessions: [{ id: "phone", label, scopes: ["read"], expiresAt: Date.now() + 60_000 }] }))
  })
  assert.equal(await link(["list"], options), 0)
  assert.deepEqual(lines, ["Devices", `  phone  ${label}  read  never seen`])
})

test("link serve keeps a split label whole, and a second one leaves its socket working", { timeout: 20_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-control-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const options = { where, env, siteOrigin, logger: { info() {}, warn() {} }, port: 0, tailscale: false }
  const served = await startLink(options)
  t.after(() => served.close())
  const socketPath = join(where.data, "link", "control.sock")
  const call = (method, path, text) => new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path }, async res => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(await res.toArray()).toString()) }))
    req.on("error", reject)
    writeInBytes(req, text)
  })
  const label = "café 日本 📱"
  assert.equal((await call("POST", "/grant", JSON.stringify({ scopes: ["read"], label }))).status, 200)
  await assert.rejects(startLink(options), /already running/)
  const { status, body } = await call("GET", "/list", "")
  assert.equal(status, 200)
  assert.deepEqual(body.grants.map(grant => grant.label), [label])
})
