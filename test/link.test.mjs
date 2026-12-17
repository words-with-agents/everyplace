import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { readPairingLink } from "fleetlink/pairing"
import { createEventLog } from "fleetlink/stream"
import { createSpanRecorder, newTrace } from "fleetlink/trace"
import { findSession } from "../app/utils/link-resume.ts"
import { startLink } from "../cli/src/link.mjs"
import { createSessions, sessionMethods, sessionSources } from "../cli/src/link-sessions.mjs"
import { CLAUDE_ID, CODEX_ID, SITE, cli, fixtures, freePort, linkCommand, pairDevice, portRefuses, run, until } from "./link-fixtures.mjs"

test("link serves agent sessions to paired devices and survives a restart", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine } = fixtures(root)
  const port = await freePort()
  const wide = []
  const logger = { info: event => wide.push(event), warn: event => wide.push(event) }
  const methods = (sessions, sender) => ({ ...sessionMethods(sessions, sender), "test.send": { scope: "send", run: () => "sent" } })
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
  assert.deepEqual(listed.sessions.find(session => session.tool === "claude").t3, { environmentId: "env", threadId: "thread-1", title: "Demo thread", current: true })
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
  await assert.rejects(linkCommand(env, "revoke", "-dash"), /There is no device or link -dash/)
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

test("a T3 thread names the session its latest run uses, and none once it is deleted", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-t3-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const t3Dir = join(where.home, ".t3")
  const events = createEventLog()
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} }, t3Dir, sendable: () => null, pollMs: 30 })
  t.after(() => sessions.close())
  const named = async id => findSession((await sessions.list()).sessions, id)?.id
  assert.equal(await named("t3:thread-1"), `claude:${CLAUDE_ID}`)
  assert.equal(await named("t3-thread://v2/env/thread-1"), `claude:${CLAUDE_ID}`)
  assert.equal(await named("t3-thread://v2/another/thread-1"), undefined)
  assert.equal(await named("t3:thread-2"), undefined)

  const db = new DatabaseSync(join(t3Dir, "userdata", "statev2.sqlite"))
  t.after(() => db.close())
  // The old provider thread was touched last, so only the run order tells which session is current.
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt-2', 'thread-1', '2026-12-16T09:00:00Z', ?)").run(JSON.stringify({ nativeThreadRef: { nativeId: CODEX_ID } }))
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('run-2', 'thread-1', 2, 'pt-2')")
  await until(() => events.head("sessions") === 1, "provider switch")
  assert.equal(await named("t3:thread-1"), `codex:${CODEX_ID}`)
  db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-16T11:00:00Z'")
  await until(() => events.head("sessions") === 2, "thread deletion")
  assert.equal(await named("t3:thread-1"), undefined)
})

test("serve lets pages from an exact https origin in and refuses anything looser", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-origin-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env } = fixtures(root)
  for (const origin of ["https://tailnet.example/", "https://tailnet.example/link", "https://*.example", "http://tailnet.example", "tailnet.example"])
    await assert.rejects(linkCommand(env, "serve", "--no-tailscale", "--origin", origin), { stderr: /an exact https:\/\/ origin with no path/ })

  const page = "https://box.tailnet.example:8443"
  const port = await freePort()
  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--port", String(port), "--origin", page, "--origin", "http://localhost:3999"], { env, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.exitCode === null && child.kill("SIGKILL"))
  let stdout = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  await until(() => stdout.includes("Serving agent sessions at"), "serve to start", 15_000)
  const allowed = origin => fetch(`http://127.0.0.1:${port}/.well-known/fleetlink`, { headers: { origin } }).then(res => res.headers.get("access-control-allow-origin"))
  assert.equal(await allowed(page), page)
  assert.equal(await allowed("https://other.tailnet.example:8443"), null)
  child.kill("SIGTERM")
  await once(child, "exit")
})

test("serve refuses a machine key that others can read or that is a symlink", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-key-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const logger = { info() {}, warn() {} }
  const start = () => startLink({ where, env, siteOrigin: SITE, logger, port: 0, tailscale: false })
  await (await start()).close()
  const key = join(where.data, "link", "machine-key.json")
  chmodSync(key, 0o644)
  await assert.rejects(start(), /chmod 600/)
  chmodSync(key, 0o600)
  renameSync(key, `${key}.real`)
  symlinkSync(`${key}.real`, key)
  await assert.rejects(start(), /not a symlink/)
})
