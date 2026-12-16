import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer, connect as connectTcp } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { promisify } from "node:util"
import { createKeyPair } from "fleetlink/identity"
import { readPairingLink, redeemPairing } from "fleetlink/pairing"
import { loopbackRoute } from "fleetlink/routes"
import { connect } from "fleetlink/stream"
import { newTrace } from "fleetlink/trace"
import { startLink } from "../cli/src/link.mjs"
import { sessionMethods } from "../cli/src/link-sessions.mjs"
import { paths } from "../cli/src/main.mjs"

const run = promisify(execFile)
const cli = new URL("../cli/bin/everyplace.mjs", import.meta.url).pathname
const SITE = "https://everyplace.example"
const CLAUDE_ID = "0199abcd-1111-4111-8111-111111111111"
const CODEX_ID = "0199abcd-2222-4222-8222-222222222222"
const line = record => JSON.stringify(record) + "\n"
const at = seconds => new Date(Date.now() - 60_000 + seconds * 1000).toISOString()

/** A Claude Code account in the Teleproxy pool, a Codex home and a T3 database that knows the Claude session. */
function fixtures(root) {
  const env = { PATH: process.env.PATH, EVERYPLACE_TEST_HOME: join(root, "home"), EVERYPLACE_HOME: join(root, "data"), EVERYPLACE_SERVER: SITE }
  const where = paths(env)
  const project = join(where.data, "accounts", "claude", "work", "projects", "-work-demo")
  mkdirSync(project, { recursive: true })
  const claude = join(project, `${CLAUDE_ID}.jsonl`)
  const base = { sessionId: CLAUDE_ID, cwd: "/work/demo", version: "2.0.0" }
  const claudeLine = (uuid, parentUuid, seconds, role, content) => line({ ...base, type: role, uuid, parentUuid, timestamp: at(seconds), message: { role, content } })
  writeFileSync(claude,
    claudeLine("u1", null, 0, "user", "Count the files in the demo folder") +
    claudeLine("a1", "u1", 1, "assistant", [{ type: "text", text: "I will list them." }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls /work/demo | wc -l" } }]) +
    claudeLine("r1", "a1", 2, "user", [{ type: "tool_result", tool_use_id: "tu1", content: "3" }]) +
    claudeLine("a2", "r1", 3, "assistant", [{ type: "text", text: "There are 3 files." }]))

  const rollouts = join(where.home, ".codex", "sessions", "2026", "12", "16")
  mkdirSync(rollouts, { recursive: true })
  writeFileSync(join(rollouts, `rollout-2026-12-16T10-00-00-${CODEX_ID}.jsonl`),
    line({ timestamp: at(0), type: "session_meta", payload: { id: CODEX_ID, timestamp: at(0), cwd: "/work/other", originator: "codex_cli_rs", cli_version: "0.50.0" } }) +
    line({ timestamp: at(1), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Explain the build script" }] } }) +
    line({ timestamp: at(2), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "It bundles the CLI." }] } }))

  mkdirSync(join(where.home, ".t3", "userdata"), { recursive: true })
  const db = new DatabaseSync(join(where.home, ".t3", "userdata", "statev2.sqlite"))
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('thread-1', 'Demo thread', NULL);`)
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt-1', 'thread-1', '2026-12-16T10:00:00Z', ?)").run(JSON.stringify({ nativeThreadRef: { nativeId: CLAUDE_ID } }))
  db.close()
  return { env, where, claude, claudeLine }
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

const linkCommand = (env, ...args) => run(process.execPath, [cli, "link", ...args], { env }).then(({ stdout }) => stdout)

function until(check, what, ms = 5000) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      const value = check()
      if (value) return resolve(value)
      if (Date.now() - started > ms) return reject(new Error(`Timed out waiting for ${what}.`))
      setTimeout(tick, 20)
    }
    tick()
  })
}

async function pairDevice(env, label, ...flags) {
  const link = (await linkCommand(env, "pair", "--label", label, ...flags)).split("\n")[0]
  const key = await createKeyPair()
  const credential = await redeemPairing({ target: link, key, routes: [loopbackRoute()], label })
  return { link, key, credential, open: () => connect({ credential, key, routes: [loopbackRoute()] }) }
}

const portRefuses = port => new Promise(resolve => {
  const socket = connectTcp(port, "127.0.0.1")
  socket.once("connect", () => { socket.destroy(); resolve(false) })
  socket.once("error", () => resolve(true))
})

test("link serves agent sessions to paired devices and survives a restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine } = fixtures(root)
  const port = await freePort()
  const wide = []
  const logger = { info: event => wide.push(event), warn: event => wide.push(event) }
  const methods = sessions => ({ ...sessionMethods(sessions), "test.send": { scope: "send", run: () => "sent" } })
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port, tailscale: false, methods })
  t.after(() => served.close())

  const phone = await pairDevice(env, "phone")
  assert.ok(phone.link.startsWith(`${SITE}/link#`))
  const conn = phone.open()
  t.after(() => conn.close())

  const listTrace = newTrace()
  const listed = await conn.request("sessions.list", {}, { trace: listTrace })
  assert.deepEqual(listed.sessions.map(session => [session.id, session.tool, session.title, session.folder]).sort(), [
    [`claude:${CLAUDE_ID}`, "claude", "Count the files in the demo folder", "/work/demo"],
    [`codex:${CODEX_ID}`, "codex", "Explain the build script", "/work/other"],
  ])
  assert.deepEqual(listed.sessions.find(session => session.tool === "claude").t3, { threadId: "thread-1", title: "Demo thread" })
  assert.equal(listed.sessions.find(session => session.tool === "codex").t3, undefined)
  assert.ok(listed.ageMs >= 0 && listed.cachedAt <= Date.now())

  const { spans } = await conn.request("trace.get", { traceId: listTrace.traceId })
  const names = spans.map(span => `${span.hop} ${span.name}`)
  assert.ok(names.includes("machine machine.request"), names.join(", "))
  assert.ok(names.includes("handler handler.sessions.list"), names.join(", "))
  assert.ok(names.includes("handler sessions.cache.read"), names.join(", "))

  const tail = await conn.request("sessions.tail", { id: `claude:${CLAUDE_ID}`, limit: 10 })
  assert.deepEqual(tail.messages.map(message => [message.role, message.text]), [
    ["user", "Count the files in the demo folder"],
    ["assistant", "I will list them."],
    ["user", ""],
    ["assistant", "There are 3 files."],
  ])
  assert.deepEqual(tail.messages[1].tools, [{ id: "tu1", name: "Bash", input: JSON.stringify({ command: "ls /work/demo | wc -l" }) }])
  assert.deepEqual(tail.messages[2].results, [{ id: "tu1", text: "3", error: false }])
  const codexTail = await conn.request("sessions.tail", { id: `codex:${CODEX_ID}`, limit: 1 })
  assert.deepEqual(codexTail.messages.map(message => message.text), ["It bundles the CLI."])

  const received = []
  const unsubscribe = conn.subscribe(`session:claude:${CLAUDE_ID}`, message => received.push(message))
  const snapshot = await until(() => received.find(message => message.kind === "snapshot"), "the snapshot")
  assert.equal(snapshot.data.messages.length, 4)
  assert.equal(served.sessions.watching(), 1)
  appendFileSync(claude, claudeLine("u2", "a2", 5, "user", "Now count the hidden ones"))
  appendFileSync(claude, claudeLine("a3", "u2", 6, "assistant", [{ type: "text", text: "There is 1 hidden file." }]))
  await until(() => received.filter(message => message.kind === "event").length >= 2, "two events")
  await new Promise(resolve => setTimeout(resolve, 300))
  const events = received.filter(message => message.kind === "event")
  assert.deepEqual(events.map(event => [event.data.type, event.data.message.role, event.data.message.text]), [
    ["message", "user", "Now count the hidden ones"],
    ["message", "assistant", "There is 1 hidden file."],
  ])
  assert.ok(events[1].seq > events[0].seq)
  unsubscribe()
  await until(() => served.sessions.watching() === 0, "the watcher to stop")

  const lists = []
  const stopLists = conn.subscribe("sessions", message => lists.push(message))
  const listSnapshot = await until(() => lists.find(message => message.kind === "snapshot"), "the sessions snapshot")
  assert.equal(listSnapshot.data.sessions.length, 2)
  stopLists()

  await assert.rejects(conn.request("test.send", {}), { code: "insufficient_scope" })
  const writer = await pairDevice(env, "laptop", "--send")
  const writerConn = writer.open()
  assert.equal(await writerConn.request("test.send", {}), "sent")
  writerConn.close()

  const listing = await linkCommand(env, "list")
  assert.match(listing, /phone {2}read {2}seen /)
  assert.match(listing, /laptop {2}read,send/)
  for (const device of [phone, writer]) {
    const { secret } = readPairingLink(device.link)
    assert.ok(!listing.includes(secret))
    assert.ok(!readFileSync(join(where.data, "link", "pairing.json"), "utf8").includes(secret))
  }
  assert.equal(statSync(join(where.data, "link", "pairing.json")).mode & 0o777, 0o600)
  assert.equal(statSync(join(where.data, "link", "machine-key.json")).mode & 0o777, 0o600)
  assert.equal(statSync(join(where.data, "link", "control.sock")).mode & 0o777, 0o600)

  const spanEvents = wide.filter(event => event.span)
  assert.ok(spanEvents.length > 0)
  for (const { span } of spanEvents) assert.deepEqual(Object.keys(span).sort(), ["code", "durationMs", "hop", "name", "parentId", "spanId", "traceId"])
  assert.ok(!JSON.stringify(wide).includes("hidden"))

  conn.close()
  await served.close()
  assert.equal(existsSync(join(where.data, "link", "control.sock")), false)

  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--port", String(port)], { env, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.exitCode === null && child.kill("SIGKILL"))
  let stdout = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  await until(() => stdout.includes("Serving agent sessions at"), "serve to start", 15_000)

  const again = phone.open()
  t.after(() => again.close())
  const relisted = await again.request("sessions.list", { limit: 1 })
  assert.equal(relisted.sessions.length, 1)
  assert.equal(relisted.sessions[0].id, `claude:${CLAUDE_ID}`)

  const states = []
  again.onState(status => states.push(status.state))
  const deviceId = (await linkCommand(env, "list")).split("\n").find(row => row.includes("phone")).trim().split(/\s+/)[0]
  assert.match(await linkCommand(env, "revoke", deviceId), /Revoked/)
  await until(() => states.includes("blocked"), "the revoked device to be blocked")
  assert.doesNotMatch(await linkCommand(env, "list"), /phone/)

  const { stdout: kids } = await run("pgrep", ["-P", String(child.pid)]).catch(error => error)
  child.kill("SIGTERM")
  const [code] = await once(child, "exit")
  assert.equal(code, 0)
  assert.ok(await portRefuses(port))
  assert.equal(existsSync(join(where.data, "link", "control.sock")), false)
  for (const pid of kids.split("\n").filter(Boolean)) assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" })
})
