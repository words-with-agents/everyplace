import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { readPairingLink } from "fleetlink/pairing"
import { createEventLog } from "fleetlink/stream"
import { createSpanRecorder, newTrace } from "fleetlink/trace"
import { findSession } from "../app/utils/link-resume.ts"
import { linkHost, startLink } from "../cli/src/link.mjs"
import { createSender } from "../cli/src/link-send.mjs"
import { countedLog, createSessions, poolDir, sessionMethods, sessionSources } from "../cli/src/link-sessions.mjs"
import { ANTIGRAVITY_ID, CLAUDE_ID, CODEX_ID, SITE, antigravity, antigravityStep, cli, fixtures, freePort, linkCommand, pairDevice, portRefuses, run, until } from "./link-fixtures.mjs"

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

test("an empty Claude home sees its first session without reading the process profile", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-profile-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const external = join(root, "external")
  renameSync(join(where.data, "accounts", "claude", "work"), external)
  const old = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = external
  t.after(() => {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = old
  })

  const { claude } = sessionSources(env, where)
  assert.deepEqual(await claude.files(), [])
  const explicit = sessionSources({ ...env, CLAUDE_CONFIG_DIR: external }, where)
  assert.equal((await explicit.claude.files()).length, 1)
  renameSync(external, join(where.home, ".claude"))
  assert.equal((await claude.files()).length, 1)
})

test("sessionSources resolves CLAUDE_CONFIG_DIR and relative CODEX_HOME through whohosts/paths", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-paths-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claudeLine } = fixtures(root)
  const customClaude = join(where.home, "custom-claude")
  renameSync(join(where.data, "accounts", "claude", "work"), customClaude)
  // Keep a second pool account present so claudeProjects does not take its empty-list fallback.
  const poolProject = join(where.data, "accounts", "claude", "other", "projects", "p")
  const poolFile = join(poolProject, "0199abcd-0000-4000-8000-000000000099.jsonl")
  mkdirSync(poolProject, { recursive: true })
  writeFileSync(poolFile, claudeLine("u1", null, 0, "user", "Pool prompt"))

  const customCodex = join(where.home, "nested", "codex-profile")
  mkdirSync(customCodex, { recursive: true })
  renameSync(join(where.home, ".codex", "sessions"), join(customCodex, "sessions"))

  const sources = sessionSources({ ...env, CLAUDE_CONFIG_DIR: "~/custom-claude", CODEX_HOME: "nested/codex-profile" }, where)
  const claudeFiles = (await sources.claude.files()).map(file => file.path)
  assert.ok(claudeFiles.some(path => path.includes("custom-claude")), `expected ~/custom-claude session, got ${claudeFiles.join(", ")}`)
  assert.ok(claudeFiles.some(path => path.includes("0199abcd-0000-4000-8000-000000000099.jsonl")))
  const codexFiles = (await sources.codex.files()).map(file => file.path)
  assert.ok(codexFiles.some(path => path.includes("nested/codex-profile")), `expected relative CODEX_HOME session, got ${codexFiles.join(", ")}`)
})

test("a T3 thread names the session its latest run uses, and none once it is deleted", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-t3-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const t3Dir = join(where.home, ".t3")
  const events = createEventLog()
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} }, t3Dir, sendable: () => null, pollMs: 30 })
  t.after(() => sessions.close())
  t.after(countedLog(events, sessions).subscribe("sessions", () => {}))
  const named = async id => findSession((await sessions.list()).sessions, id)?.id
  assert.equal(await named("t3:thread-1"), `claude:${CLAUDE_ID}`)
  assert.equal(await named("t3-thread://v2/env/thread-1"), `claude:${CLAUDE_ID}`)
  assert.equal(await named("t3-thread://v2/another/thread-1"), undefined)
  assert.equal(await named("t3:thread-2"), undefined)

  const db = new DatabaseSync(join(t3Dir, "userdata", "statev2.sqlite"))
  t.after(() => db.close())
  // The old provider thread was touched last, so only the run order tells which session is current.
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt-2', 'thread-1', '2026-12-16T09:00:00Z', ?)").run(JSON.stringify({ nativeThreadRef: { nativeId: CODEX_ID } }))
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('run-2', 'thread-1', 2, 'pt-2', 'completed')")
  await until(() => events.head("sessions") === 1, "provider switch")
  assert.equal(await named("t3:thread-1"), `codex:${CODEX_ID}`)
  db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-16T11:00:00Z'")
  await until(() => events.head("sessions") === 2, "thread deletion")
  assert.equal(await named("t3:thread-1"), undefined)
})

const quiet = { info() {}, warn() {} }
const DAY = 24 * 60 * 60 * 1000

test("the session list is checked while a device watches it, and on a read when nobody does", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-idle-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine } = fixtures(root)
  const base = sessionSources(env, where)
  const events = createEventLog()
  let walks = 0
  const counted = { files: () => { walks++; return base.claude.files() } }
  const sessions = createSessions({ sources: { ...base, claude: counted }, events, recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null, pollMs: 40 })
  t.after(() => sessions.close())
  const idle = () => new Promise(resolve => setTimeout(resolve, 400))

  await sessions.list()
  await idle()
  assert.equal(walks, 1)

  // Readers that find the list old share one check.
  const [listed, entry, snapshot] = await Promise.all([sessions.list(), sessions.entry(`claude:${CLAUDE_ID}`), sessions.snapshot("sessions", {})])
  assert.equal(walks, 2)
  assert.equal(listed.sessions.length, 2)
  assert.equal(entry.path, claude)
  assert.equal(snapshot.data.cachedAt, listed.cachedAt)

  // A change made while nobody watched reaches the next subscriber without a read.
  appendFileSync(claude, claudeLine("u2", "a2", 5, "user", "Now count the hidden ones"))
  await idle()
  assert.equal(events.head("sessions"), 0)
  const seen = []
  const detach = countedLog(events, sessions).subscribe("sessions", event => seen.push(event.data.type))
  await until(() => seen.length === 1, "the change")
  assert.deepEqual(seen, ["changed"])
  const subscribed = walks
  await until(() => walks >= subscribed + 2, "two polls")

  detach()
  const released = walks
  await idle()
  assert.equal(walks, released)
})

test("a device watching the list gets the cached one at once, then one changed from the check behind it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-behind-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine } = fixtures(root)
  const base = sessionSources(env, where)
  const events = createEventLog()
  const warned = []
  let walks = 0
  let checked = 0
  let gate
  let broken = false
  const slow = { files: async () => {
    walks++
    await gate
    if (broken) throw new Error("unreadable")
    return base.claude.files()
  } }
  const sessions = createSessions({ sources: { ...base, claude: slow }, events, recorder: createSpanRecorder({ sink: span => span.name === "sessions.refresh" && checked++ }), logger: { info() {}, warn: event => warned.push(event.link.event) }, t3Dir: join(where.home, ".t3"), sendable: () => null, pollMs: 100 })
  t.after(() => sessions.close())
  const idle = () => new Promise(resolve => setTimeout(resolve, 300))
  // Long enough after the last check for the list to count as old.
  const rest = async () => {
    await until(() => checked === walks, "the check to end")
    await idle()
  }
  const hold = () => {
    let open
    gate = new Promise((resolve) => { open = resolve })
    return open
  }
  const at = list => list.sessions.find(session => session.id === `claude:${CLAUDE_ID}`).lastActivity
  const seen = []
  const watch = () => countedLog(events, sessions).subscribe("sessions", event => seen.push(event.data.type))

  const first = await sessions.list()
  await rest()
  appendFileSync(claude, claudeLine("u2", "a2", 5, "user", "Now count the hidden ones"))

  // The check has not ended when the list and the snapshot answer.
  let open = hold()
  let detach = watch()
  const [cached, snapshot] = await Promise.all([sessions.list(), sessions.snapshot("sessions", {})])
  assert.equal(walks, 2)
  assert.equal(at(cached), at(first))
  assert.equal(snapshot.data.cachedAt, first.cachedAt)
  assert.ok(cached.ageMs >= 300)
  assert.equal(events.head("sessions"), 0)
  open()
  await until(() => seen.length === 1, "the change")
  const relisted = await sessions.list()
  assert.ok(at(relisted) > at(first) && relisted.cachedAt > first.cachedAt)
  await idle()
  assert.deepEqual(seen, ["changed"])

  // Nothing differs this time, and the device still hears it, so it can show when the list was last checked.
  detach()
  await rest()
  open = hold()
  detach = watch()
  assert.ok((await sessions.list()).ageMs >= 300)
  assert.equal(seen.length, 1)
  open()
  await until(() => seen.length === 2, "the check behind an unchanged list")
  await idle()
  assert.equal(seen.length, 2)

  // A failed check keeps the old list and is not repeated by the next read. The device hears once it works again.
  detach()
  await rest()
  broken = true
  const kept = await sessions.list()
  assert.deepEqual([kept.sessions.length, kept.ageMs >= 300, warned.at(-1)], [2, true, "sessions_refresh_failed"])
  const failed = walks
  await sessions.list()
  assert.equal(walks, failed)
  await rest()
  detach = watch()
  await sessions.list()
  await until(() => walks > failed + 1, "a failed poll")
  assert.equal(seen.length, 2)
  broken = false
  await until(() => seen.length === 3, "the check that works again")
  detach()

  // With nobody subscribed, a reader waits for the check, as does a read by id while someone is.
  await rest()
  open = hold()
  let answered = 0
  const waiting = sessions.list().then(() => answered++)
  await idle()
  detach = watch()
  const byId = sessions.list({ ids: [`claude:${CLAUDE_ID}`] }).then(() => answered++)
  await idle()
  assert.equal(answered, 0)
  open()
  await Promise.all([waiting, byId])
  detach()
})

test("a device that joins after the first check failed hears once a check works", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-first-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const base = sessionSources(env, where)
  const events = createEventLog()
  let broken = true
  let failed = 0
  const claude = { ...base.claude, files: async () => {
    if (broken) throw new Error("unreadable")
    return base.claude.files()
  } }
  const sessions = createSessions({ sources: { ...base, claude }, events, recorder: createSpanRecorder(), logger: { info() {}, warn: () => failed++ }, t3Dir: join(where.home, ".t3"), sendable: () => null, pollMs: 300 })
  t.after(() => sessions.close())
  await until(() => failed === 1, "the first check to fail")
  const seen = []
  const detach = countedLog(events, sessions).subscribe("sessions", event => seen.push(event.data.type))
  assert.deepEqual((await sessions.list()).sessions, [])
  broken = false
  await until(() => seen.length === 1, "the check that works")
  assert.equal((await sessions.list()).sessions.length, 2)
  detach()
})

test("a session older than the newest 200, or than the week the list covers, resolves by id", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-old-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, project, claude, claudeLine, codex } = fixtures(root)
  for (let n = 0; n < 200; n++) {
    const id = `0199abcd-4444-4444-8444-${String(n).padStart(12, "0")}`
    writeFileSync(join(project, `${id}.jsonl`), claudeLine(`n${n}`, null, 0, "user", `Newer session ${n}`).replace(CLAUDE_ID, id))
  }
  utimesSync(claude, new Date(Date.now() - DAY), new Date(Date.now() - DAY))
  utimesSync(codex, new Date(Date.now() - 30 * DAY), new Date(Date.now() - 30 * DAY))
  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())

  const recent = (await sessions.list({ limit: 500 })).sessions.map(session => session.id)
  assert.equal(recent.length, 200)
  assert.ok(!recent.includes(`claude:${CLAUDE_ID}`) && !recent.includes(`codex:${CODEX_ID}`))
  const { sessions: found } = await sessions.list({ ids: [`claude:${CLAUDE_ID}`, `codex:${CODEX_ID}`, "codex:missing"] })
  assert.deepEqual(found.map(session => [session.id, session.title, session.folder, session.t3?.threadId]), [
    [`claude:${CLAUDE_ID}`, "Count the files in the demo folder", "/work/demo", "thread-1"],
    [`codex:${CODEX_ID}`, "Explain the build script", "/work/other", undefined],
  ])
  assert.ok(found.every(session => !("path" in session)))
  assert.equal((await sessions.entry(`claude:${CLAUDE_ID}`)).path, claude)
  assert.equal((await sessions.tail({ id: `codex:${CODEX_ID}` })).messages.length, 2)
})

test("a session followed again reads its transcript from where the last follow stopped", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-position-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine } = fixtures(root)
  const sources = sessionSources(env, where)
  const resume = t.mock.method(Object.getPrototypeOf(sources.claude), "resume")
  const sessions = createSessions({ sources, events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} }, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  const id = `claude:${CLAUDE_ID}`
  const texts = async () => (await sessions.snapshot(`session:${id}`, {})).data.messages.map(message => message.text)
  const followed = async (check) => {
    const following = await sessions.follow(id, { see() {} })
    await check()
    following.stop()
    assert.equal(sessions.watching(), 0)
  }
  const old = ["Count the files in the demo folder", "I will list them.", "", "There are 3 files."]

  await followed(async () => assert.deepEqual(await texts(), old))
  assert.deepEqual(resume.mock.calls[0].arguments[1], { from: "end" })
  // Each later follow is one read, from the position the last one left.
  const warm = async (expected) => {
    resume.mock.resetCalls()
    await followed(async () => assert.deepEqual(await texts(), expected))
    assert.deepEqual(resume.mock.calls.map(call => typeof call.arguments[1].position), ["string"])
  }
  appendFileSync(claude, claudeLine("u2", "a2", 4, "user", "And the folders?"))
  await warm([...old, "And the folders?"])

  // A transcript rewritten since the last read, longer or shorter, is read again from the top.
  writeFileSync(claude, readFileSync(claude, "utf8").replaceAll("demo folder", "other folder") + claudeLine("a3", "u2", 5, "assistant", "There are 2 folders."))
  await warm(["Count the files in the other folder", ...old.slice(1), "And the folders?", "There are 2 folders."])
  writeFileSync(claude, claudeLine("u1", null, 6, "user", "Start over"))
  await warm(["Start over"])
})

test("a first follow starts at the end of the transcript, and a snapshot then reads all of it once", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-end-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine } = fixtures(root)
  const sources = sessionSources(env, where)
  const source = Object.getPrototypeOf(sources.claude)
  const read = source.resume
  // The transcript gains a line while the snapshot reads it from the top.
  const resume = t.mock.method(source, "resume", async function (path, options) {
    const result = await read.call(this, path, options)
    if (!options) appendFileSync(claude, claudeLine("a4", "a3", 6, "assistant", "And 1 link."))
    return result
  })
  const events = createEventLog()
  const sessions = createSessions({ sources, events, recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  const id = `claude:${CLAUDE_ID}`
  const appended = []
  events.subscribe(`session:${id}`, event => appended.push(event.data.message.text))
  const seen = []
  const hour = new Date(Date.now() - 60 * 60_000)
  utimesSync(claude, hour, hour)

  const following = await sessions.follow(id, { see: (message) => { seen.push(message.text) } }, { since: Date.now() - 1000 })
  t.after(() => following.stop())
  assert.deepEqual(resume.mock.calls[0].arguments[1], { from: "end" })
  assert.deepEqual((await resume.mock.calls[0].result).messages, [])
  appendFileSync(claude, claudeLine("u2", "a2", 4, "user", "And the folders?"))
  await following.settle()
  assert.deepEqual(seen, ["And the folders?"])
  assert.ok(resume.mock.calls.every(call => call.arguments[1]), "no read from the top")

  appendFileSync(claude, claudeLine("a3", "u2", 5, "assistant", "There are 2 folders."))
  const snapshot = await sessions.snapshot(`session:${id}`, {})
  const late = ["And the folders?", "There are 2 folders.", "And 1 link."]
  assert.deepEqual(snapshot.data.messages.map(message => message.text), ["Count the files in the demo folder", "I will list them.", "", "There are 3 files.", ...late])
  assert.deepEqual([seen, appended, snapshot.seq], [late, late, 3])
})

test("listing the Claude Code and Codex transcripts leaves the event loop free", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-files-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  for (const [tool, source] of Object.entries(sessionSources(env, where)).slice(0, 2)) {
    let turns = 0
    let done = false
    const turn = () => done || setImmediate(() => { turns += 1; turn() })
    const listing = source.files()
    turn()
    assert.equal((await listing).length, 1)
    done = true
    assert.ok(turns > 0, `${tool} listed its files in one go`)
  }
})

test("a cold follow with since replays messages appended while the transcript was being read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-since-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude } = fixtures(root)
  const sources = sessionSources(env, where)
  const sessions = createSessions({ sources, events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} }, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  const id = `claude:${CLAUDE_ID}`
  const since = Date.now() - 1000
  const now = new Date().toISOString()
  appendFileSync(claude, `${JSON.stringify({ sessionId: CLAUDE_ID, cwd: root, version: "2.0.0", type: "user", uuid: "u-live", parentUuid: null, timestamp: now, message: { role: "user", content: "Live wake" } })}\n`)
  const seen = []
  const following = await sessions.follow(id, { see: message => seen.push(message.text) }, { since })
  following.stop()
  assert.deepEqual(seen, ["Live wake"])
})

test("Antigravity conversations are listed and read as they grow, and take no messages", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-antigravity-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const conversation = antigravity(where.home, root)
  t.after(() => conversation.close())
  const recorder = createSpanRecorder({ sink() {} })
  const t3Dir = join(where.home, ".t3")
  const sender = createSender({ env, home: where.home, pool: poolDir(env, where), t3Dir, recorder, logger: quiet })
  const events = createEventLog()
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder, logger: quiet, t3Dir, sendable: sender.describe })
  t.after(() => sessions.close())
  const id = `antigravity:${ANTIGRAVITY_ID}`

  const listed = (await sessions.list()).sessions.find(session => session.tool === "antigravity")
  assert.deepEqual([listed.id, listed.title, listed.folder, listed.send], [id, "Which tests are slow?", root, null])
  const tail = await sessions.tail({ id })
  assert.deepEqual(tail.messages.map(message => [message.role, message.text]), [
    ["user", "Which tests are slow?"],
    ["assistant", "I will time them."],
    ["tool", ""],
    ["assistant", "Two tests are slow."],
  ])
  assert.deepEqual(tail.messages[1].tools, [{ id: "c1", name: "run_command", input: JSON.stringify({ CommandLine: "node --test" }) }])
  assert.deepEqual(tail.messages[2].results, [{ id: "c1", text: "2 slow tests", error: false }])

  const topic = `session:${id}`
  const seen = []
  events.subscribe(topic, event => seen.push(event.data))
  sessions.retain(topic)
  t.after(() => sessions.release(topic))
  assert.equal((await sessions.snapshot(topic, {})).data.messages.length, 4)
  conversation.add(antigravityStep(5, { prompt: "And the fast ones?" }))
  await until(() => seen.length, "the new step")
  assert.deepEqual(seen.map(data => [data.type, data.message.text]), [["message", "And the fast ones?"]])

  await assert.rejects(sender.send(sessions, { id, text: "hi" }, { signal: new AbortController().signal }), { code: "host:send_unsupported" })
})

test("Antigravity checks the old steps on resume even when they produced no message", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-antigravity-resume-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const conversation = antigravity(where.home, root)
  t.after(() => conversation.close())
  const source = sessionSources(env, where).antigravity
  const { path } = conversation
  conversation.add([999, Buffer.alloc(0)])
  const first = await source.resume(path)
  assert.equal(first.messages.length, 4)
  conversation.add(antigravityStep(5, { prompt: "Next" }))
  const next = await source.resume(path, first)
  assert.equal(next.restarted, false)
  assert.deepEqual(next.messages.map(message => message.blocks[0].text), ["Next"])

  const db = new DatabaseSync(path)
  try {
    db.prepare("UPDATE steps SET step_type = ?, step_payload = ? WHERE idx = 5").run(...antigravityStep(4, { prompt: "Inserted" }))
  } finally {
    db.close()
  }
  const changed = await source.resume(path, next)
  assert.equal(changed.restarted, true)
  assert.deepEqual(changed.messages, (await source.resume(path)).messages)
  assert.equal(changed.messages[4].blocks[0].text, "Inserted")
})

test("an Antigravity conversation that is odd does not hide the others", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-antigravity-odd-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const conversation = antigravity(where.home, root)
  conversation.close()
  const data = join(where.home, ".gemini", "antigravity-cli")
  // A summary row with a broken folder list, a conversation with no tables yet and a file that is no database.
  const summaries = new DatabaseSync(join(data, "conversation_summaries.db"))
  summaries.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)").run("odd-uris", "Other conversation", "{not json")
  summaries.close()
  copyFileSync(conversation.path, join(data, "conversations", "odd-uris.db"))
  new DatabaseSync(join(data, "conversations", "empty.db")).close()
  writeFileSync(join(data, "conversations", "garbage.db"), "not a database")
  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())

  const listed = (await sessions.list()).sessions.filter(session => session.tool === "antigravity")
  assert.equal(listed.find(session => session.id === `antigravity:${ANTIGRAVITY_ID}`)?.title, "Which tests are slow?")
  const odd = listed.find(session => session.id === "antigravity:odd-uris")
  assert.deepEqual([odd.title, odd.folder], ["Other conversation", null])
  assert.ok(listed.every(session => session.title === null || typeof session.title === "string"))
})

test("sessions.list refuses ids that are not a short list of strings", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ids-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  for (const ids of ["claude:a", [1], Array.from({ length: 51 }, (_, index) => `claude:${index}`)])
    await assert.rejects(sessions.list({ ids }), { code: "invalid_request" })
  assert.deepEqual((await sessions.list({ ids: [] })).sessions, [])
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

test("a start against a taken port costs no session work, and the next tick serves once the port frees", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-port-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  where.sessionPolicyKnown = true
  const holder = createServer().listen(0, "127.0.0.1")
  t.after(() => holder.close())
  await once(holder, "listening")
  const { port } = holder.address()
  const built = []
  const lines = []
  let served
  const methods = (sessions, sender) => {
    built.push(sessions)
    return sessionMethods(sessions, sender)
  }
  const host = linkHost({ where, env, siteOrigin: SITE, log: line => lines.push(line), start: async options => (served = await startLink({ ...options, port, tailscale: false, methods })) })
  t.after(() => host.close())

  for (let i = 0; i < 50; i++) await host.tick()
  assert.equal(built.length, 0)
  assert.equal(existsSync(join(where.data, "link", "machine-key.json")), false)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /EADDRINUSE/)

  await new Promise(resolve => holder.close(resolve))
  await host.tick()
  assert.equal(built.length, 1)
  assert.equal(served.endpoints().length, 1)
  assert.equal(await portRefuses(port), false)
})

test("a port taken between the check and the listen still fails the start and leaves nothing behind", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-race-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const port = await freePort()
  let thief
  t.after(() => thief?.close())
  const methods = (sessions, sender) => {
    thief = createServer().listen(port, "127.0.0.1")
    return sessionMethods(sessions, sender)
  }
  await assert.rejects(startLink({ where, env, siteOrigin: SITE, logger: { info() {}, warn() {} }, port, tailscale: false, methods }), /EADDRINUSE/)
  assert.equal(existsSync(join(where.data, "link", "control.sock")), false)
  await new Promise(resolve => thief.close(resolve))
  await (await startLink({ where, env, siteOrigin: SITE, logger: { info() {}, warn() {} }, port, tailscale: false })).close()
})

test("parallel recentFiles, heads and lookUp preserve deterministic order and reuse tool file lists", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-parallel-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, project, claude, claudeLine } = fixtures(root)
  const now = Date.now()
  utimesSync(claude, new Date(now - DAY), new Date(now - DAY))
  const ids = []
  for (let n = 0; n < 30; n++) {
    const id = `0199abcd-5555-4444-8444-${String(n).padStart(12, "0")}`
    ids.push(id)
    const file = join(project, `${id}.jsonl`)
    writeFileSync(file, claudeLine(`u${n}`, null, 0, "user", `Session prompt ${n}`).replace(CLAUDE_ID, id))
    const mtime = new Date(now - (30 - n) * 60_000)
    utimesSync(file, mtime, mtime)
  }
  const base = sessionSources(env, where)
  let inFlight = 0
  let maxConcurrent = 0
  let claudeFileCalls = 0
  const wrap = (source, trackClaude = false) => ({
    files: async () => {
      if (trackClaude) claudeFileCalls++
      inFlight++
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      await new Promise(resolve => setTimeout(resolve, 15))
      try {
        return await source.files()
      } finally {
        inFlight--
      }
    },
  })
  const sessions = createSessions({
    sources: { claude: wrap(base.claude, true), codex: wrap(base.codex), antigravity: wrap(base.antigravity) },
    events: createEventLog(),
    recorder: createSpanRecorder({ sink() {} }),
    logger: quiet,
    t3Dir: join(where.home, ".t3"),
    sendable: () => null,
    perTool: 20,
  })
  t.after(() => sessions.close())

  const listed = (await sessions.list({ limit: 50 })).sessions.filter(s => s.tool === "claude")
  assert.ok(maxConcurrent >= 2, `expected concurrent source.files(), saw max ${maxConcurrent}`)
  assert.equal(listed.length, 20)
  // Newest 20 sessions (n = 29 down to 10) in descending lastActivity order with matching titles.
  assert.deepEqual(listed.map(s => [s.id, s.title]), ids.slice(-20).reverse().map((id, i) => [`claude:${id}`, `Session prompt ${29 - i}`]))

  // Looking up 6 older sessions not in the top 20 preserves exact requested order and scans claude.files() once.
  claudeFileCalls = 0
  const requested = [ids[2], ids[0], ids[5], "claude:missing", ids[1], ids[4]].map(id => id.includes(":") ? id : `claude:${id}`)
  const lookedUp = (await sessions.list({ ids: requested })).sessions
  assert.equal(claudeFileCalls, 1)
  assert.deepEqual(lookedUp.map(s => [s.id, s.title]), [
    [`claude:${ids[2]}`, "Session prompt 2"],
    [`claude:${ids[0]}`, "Session prompt 0"],
    [`claude:${ids[5]}`, "Session prompt 5"],
    [`claude:${ids[1]}`, "Session prompt 1"],
    [`claude:${ids[4]}`, "Session prompt 4"],
  ])
  await assert.rejects(sessions.list({ ids: [`claude:${ids[0]}`, "bad-id"] }), { code: "invalid_request" })
})
