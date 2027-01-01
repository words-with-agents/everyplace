import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, test } from "node:test"
import { zstdCompressSync } from "node:zlib"
import { createSource, listSourceSessions, readSourceSessionTail } from "@agntn/sessions"
import { readPairingLink } from "fleetlink/pairing"
import { createEventLog } from "fleetlink/stream"
import { createSpanRecorder, newTrace } from "fleetlink/trace"
import { findSession } from "../app/utils/link-resume.ts"
import { antigravitySource } from "../cli/src/antigravity-sessions.mjs"
import { claudePool } from "../cli/src/files.mjs"
import { linkHost, startLink } from "../cli/src/link.mjs"
import { main } from "../cli/src/main.mjs"
import { createSender } from "../cli/src/link-send.mjs"
import { countedLog, createClaudeFiles, createCodexFiles, createDirWatcher, createSessions, readJsonlHead, readJsonlTail, sessionMethods, sessionSources } from "../cli/src/link-sessions.mjs"
import { paths } from "../cli/src/main.mjs"
import { machineSetup } from "../cli/src/setup.mjs"
import { ANTIGRAVITY_ID, CLAUDE_ID, CODEX_ID, SITE, antigravity, antigravityStep, cli, fixtures, freePort, linkCommand, pairDevice, portRefuses, run, until } from "./link-fixtures.mjs"

test("an empty Claude home sees its first session without reading the process profile", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-profile-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const external = join(root, "external")
  renameSync(join(claudePool(where.home, env), "claude", "work"), external)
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

const quiet = { info() {}, warn() {} }
const DAY = 24 * 60 * 60 * 1000

describe("isolated link tests", { concurrency: 6 }, () => {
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

test("sessionSources resolves CLAUDE_CONFIG_DIR and relative CODEX_HOME through whohosts/paths", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-paths-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claudeLine } = fixtures(root)
  const customClaude = join(where.home, "custom-claude")
  renameSync(join(claudePool(where.home, env), "claude", "work"), customClaude)
  // Keep a second pool account present so claudeProjects does not take its empty-list fallback.
  const poolProject = join(claudePool(where.home, env), "claude", "other", "projects", "p")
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

test("the session list reads the accounts this computer reports, wherever its data folder is", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-accounts-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [name, moved] of Object.entries({ plain: {}, EVERYPLACE_HOME: { EVERYPLACE_HOME: join(root, "data") }, XDG_DATA_HOME: { XDG_DATA_HOME: join(root, "xdg") } })) {
    const env = { EVERYPLACE_TEST_HOME: join(root, name), ...moved }
    const where = paths(env)
    const account = join(where.home, ".local", "share", "everyplace", "accounts", "claude", "work")
    const project = join(account, "projects", "-work-demo")
    mkdirSync(project, { recursive: true })
    writeFileSync(join(account, "launch.mjs"), "")
    writeFileSync(join(project, `${CLAUDE_ID}.jsonl`), "{}\n")
    assert.deepEqual(machineSetup(where.store, where.home, env).claudeAccounts, ["work"], name)
    assert.deepEqual((await sessionSources(env, where).claude.files()).map(file => file.sessionId), [CLAUDE_ID], name)
  }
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
  // A by-ID read waits if the cache expired again, without requesting another notification.
  const relisted = await sessions.list({ ids: [`claude:${CLAUDE_ID}`] })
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
  assert.deepEqual((await sessions.list()).sessions.map(session => session.id), [`codex:${CODEX_ID}`])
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
  const sender = createSender({ env, home: where.home, pool: claudePool(where.home, env), t3Dir, recorder, logger: quiet })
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

test("createClaudeFiles skips subagents, caches settled project dirs and catches resumed old files on periodic sweep", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-claudefiles-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const projects = join(root, "projects")
  const projA = join(projects, "proj-a")
  const projB = join(projects, "proj-b")
  const subDir = join(projA, "sess-1", "subagents")
  mkdirSync(projA, { recursive: true })
  mkdirSync(projB, { recursive: true })
  mkdirSync(subDir, { recursive: true })

  const recentFile = join(projA, "0199abcd-0000-4000-8000-000000000001.jsonl")
  const oldFile = join(projB, "0199abcd-0000-4000-8000-000000000002.jsonl")
  const subFile = join(subDir, "agent-1.jsonl")
  writeFileSync(recentFile, "{}\n")
  writeFileSync(oldFile, "{}\n")
  writeFileSync(subFile, "{}\n")
  const oldDate = new Date(Date.now() - 30 * DAY)
  const settledDirDate = new Date(Date.now() - 10_000)
  utimesSync(oldFile, oldDate, oldDate)
  utimesSync(projA, settledDirDate, settledDirDate)
  utimesSync(projB, settledDirDate, settledDirDate)

  let sweepTime = Date.now()
  const listFiles = createClaudeFiles([projects], { fullSweepMs: 80, clock: () => sweepTime })
  const since = Date.now() - 7 * DAY

  // First call: skips subagents/ completely and returns only the recent top-level file.
  const first = await listFiles({ since })
  assert.deepEqual(first.map(f => f.path), [recentFile])
  // Unwindowed call still never includes subagents/.
  const all = await createClaudeFiles([projects])()
  assert.deepEqual(all.map(f => f.path).sort(), [recentFile, oldFile].sort())

  // Resume the >7d-old file in place (mtime advances, project dir mtime unchanged).
  const nowDate = new Date()
  utimesSync(oldFile, nowDate, nowDate)
  // Before fullSweepMs elapses, windowed scan skips re-statting the old file.
  const cached = await listFiles({ since })
  assert.deepEqual(cached.map(f => f.path), [recentFile])

  // Creating a brand-new file in a settled dir updates the dir mtime and is seen immediately.
  const brandNew = join(projA, "0199abcd-0000-4000-8000-000000000003.jsonl")
  writeFileSync(brandNew, "{}\n")
  const withNew = await listFiles({ since })
  assert.deepEqual(withNew.map(f => f.path).sort(), [recentFile, brandNew].sort())

  // Once fullSweepMs passes, the periodic full sweep catches the resumed old file.
  sweepTime += 100
  const swept = await listFiles({ since })
  assert.deepEqual(swept.map(f => f.path).sort(), [recentFile, oldFile, brandNew].sort())
})

test("Antigravity resume supports from:end, incremental appends, unfinished transitions and resets on shrink or edit", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ag-inc-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const conversation = antigravity(where.home, root)
  t.after(() => conversation.close())
  const source = sessionSources(env, where).antigravity
  const { path } = conversation

  // Add an unfinished step (status = 2) at the end; from:end must stop before it and return 0 messages.
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const [pendingType, pendingPayload] = antigravityStep(4, { prompt: "In progress" })
  db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, 2, ?)").run(pendingType, pendingPayload)

  const atEnd = await source.resume(path, { from: "end" })
  assert.deepEqual([atEnd.messages.length, atEnd.restarted], [0, false])

  // Finishing step 5 delivers only step 5 without restarting.
  db.prepare("UPDATE steps SET status = 3 WHERE idx = 5").run()
  const finished = await source.resume(path, { position: atEnd.position })
  assert.equal(finished.restarted, false)
  assert.deepEqual(finished.messages.map(m => m.blocks[0].text), ["In progress"])

  // Appending step 6 delivers only step 6.
  conversation.add(antigravityStep(5, { prompt: "Step six" }))
  const appended = await source.resume(path, { position: finished.position })
  assert.equal(appended.restarted, false)
  assert.deepEqual(appended.messages.map(m => m.blocks[0].text), ["Step six"])

  // Editing the last step in place with identical byte length is caught by tail digest.
  const [sameLenType, sameLenPayload] = antigravityStep(5, { prompt: "Step SIX" })
  db.prepare("UPDATE steps SET step_type = ?, step_payload = ? WHERE idx = 6").run(sameLenType, sameLenPayload)
  const editedTail = await source.resume(path, { position: appended.position })
  assert.equal(editedTail.restarted, true)
  assert.equal(editedTail.messages.at(-1).blocks[0].text, "Step SIX")

  conversation.add(antigravityStep(6, { prompt: "Step seven" }))
  const seventh = await source.resume(path, { position: editedTail.position })
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 6").run(antigravityStep(5, { prompt: "Step six" })[1])
  const editedPrefix = await source.resume(path, { position: seventh.position })
  assert.equal(editedPrefix.restarted, true)
  assert.equal(editedPrefix.messages.at(-2).blocks[0].text, "Step six")

  // Shrinking the DB triggers a full restart and returns the remaining messages.
  db.prepare("DELETE FROM steps WHERE idx > 2").run()
  const shrunk = await source.resume(path, { position: editedPrefix.position })
  assert.equal(shrunk.restarted, true)
  assert.equal(shrunk.messages.length, 2)
})

test("readHead matches @agntn/sessions across Claude (0 subagent walks), Codex (.jsonl + .json) and Antigravity batch summaries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-head-"))
  const { env, where, project, claude, claudeLine, codex } = fixtures(root)
  const lockedSub = join(project, CLAUDE_ID, "subagents")
  let titledDb
  t.after(() => {
    if (existsSync(lockedSub)) chmodSync(lockedSub, 0o755)
    if (titledDb && existsSync(titledDb)) chmodSync(titledDb, 0o600)
    rmSync(root, { recursive: true, force: true })
  })

  // Claude: multi-chunk (>64 KB) with split UTF-8, non-message lines before first 20 messages, and a locked subagents dir.
  mkdirSync(lockedSub, { recursive: true })
  writeFileSync(join(lockedSub, "agent-1.jsonl"), claudeLine("sub1", null, 0, "user", "subagent line"))
  chmodSync(lockedSub, 0o000)

  const bigPad = "é✓🚀漢字".repeat(600)
  const lines = [JSON.stringify({ type: "progress", data: bigPad }) + "\n"]
  for (let i = 0; i < 30; i++) {
    lines.push(claudeLine(`h${i}`, i ? `h${i - 1}` : null, i, i % 2 === 0 ? "user" : "assistant", i % 2 === 0 ? `Head prompt ${i} ${bigPad}` : [{ type: "text", text: `Head reply ${i}` }]))
  }
  // Trailing line without newline on a tiny file as well.
  writeFileSync(claude, lines.join(""))
  assert.ok(statSync(claude).size > 100_000)

  const claudeSrc = createSource("claude", { paths: [project] })
  const claudeSt = statSync(claude)
  const fastClaude = await readJsonlHead(claudeSrc, { path: claude, sessionId: CLAUDE_ID, mtime: claudeSt.mtimeMs }, { limit: 20, chunkStart: 4096 })
  // Compare against @agntn/sessions read (temporarily restore subagents dir for the slow oracle only).
  chmodSync(lockedSub, 0o755)
  const slowClaude = []
  for await (const m of claudeSrc.read({ sessionId: CLAUDE_ID })) {
    slowClaude.push(m)
    if (slowClaude.length === 20) break
  }
  chmodSync(lockedSub, 0o000)
  assert.deepStrictEqual(fastClaude, slowClaude)

  const summarize = async (name, msgs) => (await listSourceSessions({ name, available: () => true, async *read() { yield* msgs } }, 0, 1)).sessions[0]
  assert.deepStrictEqual(await summarize("claude", fastClaude), await summarize("claude", slowClaude))

  // Codex: .jsonl parity + legacy .json fallback.
  const codexDir = join(codex, "..")
  const codexSrc = createSource("codex", { paths: [codexDir] })
  const codexSt = statSync(codex)
  const fastCodex = await readJsonlHead(codexSrc, { path: codex, sessionId: CODEX_ID, mtime: codexSt.mtimeMs }, { limit: 20, chunkStart: 64 })
  const slowCodex = []
  for await (const m of codexSrc.read({ sessionId: CODEX_ID })) {
    slowCodex.push(m)
    if (slowCodex.length === 20) break
  }
  assert.deepStrictEqual(fastCodex, slowCodex)
  assert.deepStrictEqual(await summarize("codex", fastCodex), await summarize("codex", slowCodex))

  const legacyId = "0199abcd-7777-4777-8777-777777777777"
  writeFileSync(join(codexDir, `rollout-2026-12-16T09-00-00-${legacyId}.json`), JSON.stringify({
    session: { id: legacyId, timestamp: new Date().toISOString() },
    items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Legacy JSON prompt" }] }],
  }))

  // Antigravity: titled session skips opening <id>.db completely (proven via chmod 0o000); untitled falls back to <id>.db.
  const conversation = antigravity(where.home, root)
  conversation.close()
  const agData = join(where.home, ".gemini", "antigravity-cli")
  const titledId = "0199abcd-8888-4888-8888-888888888888"
  titledDb = join(agData, "conversations", `${titledId}.db`)
  copyFileSync(conversation.path, titledDb)
  chmodSync(titledDb, 0o000)
  const noRowId = "0199abcd-8888-4888-8888-888888888889"
  copyFileSync(conversation.path, join(agData, "conversations", `${noRowId}.db`))
  const sumDb = new DatabaseSync(join(agData, "conversation_summaries.db"))
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)").run(titledId, "Batch title from summaries", JSON.stringify([`file://${root}/titled`]))
  sumDb.close()

  // Listing succeeds with subagents/ AND titledDb both chmod 0o000 — proves 0 subagent walks and 0 titled <id>.db opens.
  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  const listed = (await sessions.list({ limit: 50 })).sessions
  const byId = new Map(listed.map(s => [s.id, s]))
  assert.equal(byId.get(`claude:${CLAUDE_ID}`).folder, "/work/demo")
  assert.ok(byId.get(`claude:${CLAUDE_ID}`).title.startsWith("Head prompt 0"))
  assert.equal(byId.get(`codex:${legacyId}`).title, "Legacy JSON prompt")
  assert.deepEqual([byId.get(`antigravity:${titledId}`).title, byId.get(`antigravity:${titledId}`).folder], ["Batch title from summaries", `${root}/titled`])
  assert.deepEqual([byId.get(`antigravity:${ANTIGRAVITY_ID}`).title, byId.get(`antigravity:${ANTIGRAVITY_ID}`).folder], ["Which tests are slow?", root])
  assert.deepEqual([byId.get(`antigravity:${noRowId}`).title, byId.get(`antigravity:${noRowId}`).folder], ["Which tests are slow?", null])
})

test("Claude and Codex listings skip broken, locked and empty entries, and a large sweep leaves the event loop free", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-stats-"))
  const locked = [join(root, "claude", "locked"), join(root, "codex", "2026", "locked")]
  t.after(() => {
    for (const dir of locked) chmodSync(dir, 0o755)
    rmSync(root, { recursive: true, force: true })
  })
  const claude = join(root, "claude")
  const codex = join(root, "codex")
  const day = join(codex, "2026", "01", "02")
  for (const dir of [join(claude, "many"), join(claude, "empty"), join(claude, "nested", "deep"), join(codex, "empty"), day, ...locked]) mkdirSync(dir, { recursive: true })
  const names = { claude: [], codex: [] }
  for (let i = 0; i < 600; i++) {
    names.claude.push(join(claude, "many", `session-${i}.jsonl`))
    names.codex.push(join(day, `rollout-2026-01-02T10-00-00-session-${i}.jsonl`))
  }
  names.claude.push(join(claude, "root.jsonl"), join(claude, "many", "linked.jsonl"))
  names.codex.push(join(codex, "2026", "rollout-2026-01-02T10-00-00-linked.jsonl"))
  const target = join(root, "target")
  writeFileSync(target, "{}\n")
  for (const path of [...names.claude, ...names.codex]) {
    if (path.includes("linked")) symlinkSync(target, path)
    else writeFileSync(path, "{}\n")
  }
  for (const dir of [join(claude, "many"), claude, day]) {
    symlinkSync(join(root, "gone"), join(dir, "broken.jsonl"))
    mkdirSync(join(dir, "folder.jsonl"))
  }
  writeFileSync(join(claude, "nested", "deep", "hidden.jsonl"), "{}\n")
  for (const dir of locked) {
    writeFileSync(join(dir, "secret.jsonl"), "{}\n")
    chmodSync(dir, 0o444) // names can be listed, files can't be read
  }

  for (const [tool, files] of [["claude", createClaudeFiles([claude, join(root, "absent")])], ["codex", createCodexFiles([codex, join(root, "absent")])]]) {
    for (const pass of ["first", "cached"]) {
      const skipped = []
      let turns = 0
      let done = false
      const spin = () => done || setImmediate(() => { turns++; spin() })
      spin()
      const listed = await files({ skipped })
      done = true
      assert.deepEqual(listed.map(file => file.path).sort(), names[tool].toSorted(), `${tool} ${pass}`)
      assert.ok(listed.every(file => file.size === 3 && file.mtime === statSync(file.path).mtimeMs))
      if (process.getuid() !== 0) assert.deepEqual([...new Set(skipped.map(error => error.code))], ["EACCES"], `${tool} ${pass}`)
      assert.ok(turns >= 2, `${tool} ${pass} held the event loop`)
    }
  }

  // Any other error still ends the listing.
  symlinkSync(join(claude, "many", "loop.jsonl"), join(claude, "many", "loop.jsonl"))
  await assert.rejects(createClaudeFiles([claude])(), { code: "ELOOP" })
  symlinkSync(join(day, "loop.jsonl"), join(day, "loop.jsonl"))
  await assert.rejects(createCodexFiles([codex])(), { code: "ELOOP" })
})

test("createCodexFiles, async antigravity files, source.locate and multiplexed dir watcher work cleanly", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-caches-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const now = Date.now()
  const today = new Date(now)
  const y = String(today.getUTCFullYear())
  const mo = String(today.getUTCMonth() + 1).padStart(2, "0")
  const da = String(today.getUTCDate()).padStart(2, "0")

  const codexSessions = join(root, "codex", "sessions")
  const codexArchived = join(root, "codex", "archived_sessions")
  const oldDay = join(codexSessions, "2024", "01", "15")
  const curDay = join(codexSessions, y, mo, da)
  mkdirSync(oldDay, { recursive: true })
  mkdirSync(curDay, { recursive: true })
  mkdirSync(codexArchived, { recursive: true })

  const oldId = "0199aaaa-1111-4111-8111-000000000001"
  const curId = "0199aaaa-1111-4111-8111-000000000002"
  const zstOnlyId = "0199aaaa-1111-4111-8111-000000000003"
  const legacyJsonId = "custom-legacy-id-99"
  const oldFile = join(oldDay, `rollout-2024-01-15T10-00-00-${oldId}.jsonl`)
  const curFile = join(curDay, `rollout-${y}-${mo}-${da}T10-00-00-${curId}.jsonl`)
  const shadowedZst = `${curFile}.zst`
  const zstOnly = join(codexArchived, `rollout-${y}-${mo}-${da}T10-00-00-${zstOnlyId}.jsonl.zst`)
  const legacyJson = join(codexArchived, "rollout-legacy.json")
  writeFileSync(oldFile, "{}\n")
  writeFileSync(curFile, "{}\n")
  writeFileSync(shadowedZst, "compressed")
  writeFileSync(zstOnly, "compressed")
  writeFileSync(legacyJson, JSON.stringify({ session: { id: legacyJsonId }, items: [] }))

  const oldDate = new Date(now - 60 * DAY)
  const settled = new Date(now - 10_000)
  utimesSync(oldFile, oldDate, oldDate)
  for (const dir of [oldDay, join(codexSessions, "2024", "01"), join(codexSessions, "2024"), curDay, codexArchived]) {
    utimesSync(dir, settled, settled)
  }

  let sweepTime = Date.now()
  const codexFiles = createCodexFiles([codexSessions, codexArchived], { fullSweepMs: 80, clock: () => sweepTime })
  const since = now - 7 * DAY
  const first = await codexFiles({ since })
  assert.deepEqual(first.map(f => f.sessionId).sort(), [curId, legacyJsonId, zstOnlyId].sort())

  // Touching the old file in a settled 2024/01/15 dir is skipped until fullSweepMs.
  utimesSync(oldFile, new Date(), new Date())
  assert.deepEqual((await codexFiles({ since })).map(f => f.sessionId).sort(), [curId, legacyJsonId, zstOnlyId].sort())

  // Creating a brand-new date dir + file is seen immediately.
  const nextDay = join(codexSessions, y, mo, da === "28" ? "27" : "28")
  mkdirSync(nextDay, { recursive: true })
  const brandNewId = "0199aaaa-1111-4111-8111-000000000004"
  writeFileSync(join(nextDay, `rollout-${y}-${mo}-28T10-00-00-${brandNewId}.jsonl`), "{}\n")
  assert.ok((await codexFiles({ since })).some(f => f.sessionId === brandNewId))

  // locate() finds old session directly without full sweep, and rejects traversal.
  const locatedOld = await codexFiles.locate(oldId)
  assert.equal(locatedOld?.path, oldFile)
  assert.equal(await codexFiles.locate("../escape"), undefined)
  assert.equal(await codexFiles.locate("nonexistent"), undefined)

  // Periodic sweep catches the resumed old file.
  sweepTime += 100
  assert.ok((await codexFiles({ since })).some(f => f.sessionId === oldId))

  // Async Antigravity files() leaves event loop free, caches settled dir, handles -wal and locate().
  const agHome = join(root, "ag-home")
  const agConv = antigravity(agHome, root)
  t.after(() => agConv.close())
  const agData = join(agHome, ".gemini", "antigravity-cli")
  const agOldId = "0199bbbb-2222-4222-8222-000000000001"
  const agOldPath = join(agData, "conversations", `${agOldId}.db`)
  copyFileSync(agConv.path, agOldPath)
  utimesSync(agOldPath, oldDate, oldDate)
  utimesSync(join(agData, "conversations"), settled, settled)

  const agSrc = antigravitySource(agData, { fullSweepMs: 80 })
  let turns = 0
  let done = false
  const spin = () => done || setImmediate(() => { turns += 1; spin() })
  const agListing = agSrc.files({ since })
  spin()
  const agRecent = await agListing
  done = true
  assert.ok(turns > 0, "antigravitySource.files() blocked the event loop synchronously")
  assert.deepEqual(agRecent.map(f => f.sessionId), [ANTIGRAVITY_ID])
  assert.equal((await agSrc.locate(agOldId))?.path, agOldPath)
  assert.equal(await agSrc.locate("../escape"), undefined)

  // Multiplexed createDirWatcher: 25 sessions in 1 dir = 1 watch(), isolated dispatch, cleans up on last unwatch.
  const opened = []
  let closed = 0
  const dw = createDirWatcher((dir, listener) => {
    const entry = { dir, listener, close() { closed++ } }
    opened.push(entry)
    return entry
  })
  const hits = Array.from({ length: 25 }, () => 0)
  const unwatch = hits.map((_, i) => dw.watch(join(root, "shared-dir", `s${i}.db`), () => { hits[i]++ }))
  assert.equal(opened.length, 1)
  assert.equal(dw.dirs(), 1)
  opened[0].listener("change", "s7.db")
  opened[0].listener("change", "s7.db-wal")
  opened[0].listener("change", "s7.db-shm")
  opened[0].listener("change", null)
  assert.equal(hits[7], 2)
  assert.equal(hits.reduce((a, b) => a + b, 0), 2)
  for (let i = 0; i < 24; i++) unwatch[i]()
  assert.equal(closed, 0)
  assert.equal(dw.dirs(), 1)
  unwatch[24]()
  assert.equal(closed, 1)
  assert.equal(dw.dirs(), 0)
})

test("Antigravity reverse-order tail and incremental resume match full decode across non-message steps, unfinished steps and early mutations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ag-tail-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agConv = antigravity(root, root)
  t.after(() => agConv.close())
  const agData = join(root, ".gemini", "antigravity-cli")
  const source = antigravitySource(agData)
  const { path } = agConv

  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const ins = db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
  ins.run(132, 3, antigravityStep(9, { result: ["", "no call ID"] })[1])
  for (let i = 0; i < 40; i++) {
    if (i % 5 === 0) ins.run(999, 3, Buffer.from("meta"))
    else if (i % 7 === 0) ins.run(14, 3, Buffer.alloc(0))
    else if (i % 2 === 0) {
      const [type, payload] = antigravityStep(10 + i, { prompt: `Turn ${i}` })
      ins.run(type, 3, payload)
    } else {
      const [type, payload] = antigravityStep(10 + i, { reply: `Reply ${i}`, calls: [[`tc-${i}`, "Bash", `{"cmd":"ls ${i}"}`]] })
      ins.run(type, 3, payload)
    }
  }
  // Trailing unfinished step (status = 2) plus a finished step after it that must remain hidden.
  const [pendType, pendPayload] = antigravityStep(100, { prompt: "Streaming unfinished" })
  ins.run(pendType, 2, pendPayload)
  const [hiddenType, hiddenPayload] = antigravityStep(101, { prompt: "After unfinished" })
  ins.run(hiddenType, 3, hiddenPayload)

  const full = await readSourceSessionTail(source, ANTIGRAVITY_ID, { limit: 100 })
  for (const limit of [1, 3, 10, 25, 100]) {
    const fast = await source.tail(path, limit)
    assert.equal(fast.total, full.total, `tail total diverged at limit=${limit}`)
    assert.deepStrictEqual(fast.messages, full.messages.slice(-limit), `tail messages diverged at limit=${limit}`)
  }

  // tail.position seamlessly resumes with 0 restarts when unfinished step finishes.
  const tailSnap = await source.tail(path, 10)
  const noop = await source.resume(path, { position: tailSnap.position })
  assert.deepEqual([noop.restarted, noop.messages.length, noop.position], [false, 0, tailSnap.position])

  db.prepare("UPDATE steps SET status = 3 WHERE step_type = ? AND status = 2").run(pendType)
  const resumed = await source.resume(path, { position: tailSnap.position })
  assert.equal(resumed.restarted, false)
  assert.deepEqual(resumed.messages.map(m => m.blocks[0].text), ["Streaming unfinished", "After unfinished"])

  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(antigravityStep(0, { prompt: "WHICH tests are slow?" })[1])
  const edited = await source.resume(path, { position: resumed.position })
  assert.equal(edited.restarted, true)
  assert.equal(edited.messages[0].blocks[0].text, "WHICH tests are slow?")

  // Bad condition 1: resize an EARLY step (idx = 1, well outside 4-row boundary) -> full replay reset.
  const [, resizedPayload] = antigravityStep(0, { prompt: "Which tests are slow? (resized early step!)" })
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(resizedPayload)
  const afterResize = await source.resume(path, { position: edited.position })
  assert.equal(afterResize.restarted, true)
  assert.equal(afterResize.messages[0].blocks[0].text, "Which tests are slow? (resized early step!)")

  // Bad condition 2: mutate status of an EARLY step (idx = 2 -> unfinished) -> full replay reset stopping before idx = 2.
  db.prepare("UPDATE steps SET status = 2 WHERE idx = 2").run()
  const afterEarlyStatus = await source.resume(path, { position: afterResize.position })
  assert.equal(afterEarlyStatus.restarted, true)
  assert.equal(afterEarlyStatus.messages.length, 1)

  // Restore idx = 2, verify corrupt/legacy cursor also cleanly restarts.
  db.prepare("UPDATE steps SET status = 3 WHERE idx = 2").run()
  const fromLegacy = await source.resume(path, { position: "5:legacyhash" })
  assert.equal(fromLegacy.restarted, true)
  assert.equal(fromLegacy.messages.length, full.total + 2)
})

test("Antigravity resume detects equal-length edits to step 1 past the 4-row boundary across live watch and reconnects", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ag-eqlen-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const conversation = antigravity(where.home, root)
  t.after(() => conversation.close())
  const { path } = conversation

  // Six finished steps so idx = 1 ("Which tests are slow?") sits outside any 4-row tail boundary.
  conversation.add(
    antigravityStep(4, { prompt: "Fifth finished step" }),
    antigravityStep(5, { reply: "Sixth finished step" }),
  )

  const agData = join(where.home, ".gemini", "antigravity-cli")
  const source = antigravitySource(agData)
  const db = new DatabaseSync(path)
  t.after(() => db.close())

  const original = db.prepare("SELECT step_payload FROM steps WHERE idx = 1").get().step_payload
  const flipFirst = (from, to) => {
    const mutated = Buffer.from(original)
    const offset = mutated.indexOf(Buffer.from(from))
    assert.ok(offset >= 0, `expected "${from}" in step 1 payload`)
    mutated.set(Buffer.from(to), offset)
    assert.equal(mutated.length, original.length)
    return mutated
  }

  // Direct resume + fresh source instance (reconnect) both detect a 1-char capitalization change at idx = 1.
  const start = await source.resume(path)
  assert.equal(start.messages.length, 6)
  assert.equal(start.messages[0].blocks[0].text, "Which tests are slow?")

  const lower = flipFirst("Which", "which")
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(lower)
  const reset = await source.resume(path, { position: start.position })
  assert.equal(reset.restarted, true)
  assert.equal(reset.messages.length, 6)
  assert.equal(reset.messages[0].blocks[0].text, "which tests are slow?")

  const reconnected = await antigravitySource(agData).resume(path, { position: start.position })
  assert.equal(reconnected.restarted, true)
  assert.equal(reconnected.messages[0].blocks[0].text, "which tests are slow?")

  // Live watched session emits a reset event, and reconnecting after an offline equal-length edit does not reuse stale text.
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(original)
  const events = createEventLog()
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  const topic = `session:antigravity:${ANTIGRAVITY_ID}`
  const seen = []
  events.subscribe(topic, event => seen.push(event.data))

  sessions.retain(topic)
  const initialSnap = await sessions.snapshot(topic, {})
  assert.equal(initialSnap.data.messages.length, 6)
  assert.equal(initialSnap.data.messages[0].text, "Which tests are slow?")

  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(lower)
  await until(() => seen.some(data => data.type === "reset"), "reset event after equal-length edit at idx 1")
  const resetEvent = seen.find(data => data.type === "reset")
  assert.equal(resetEvent.messages.length, 6)
  assert.equal(resetEvent.messages[0].text, "which tests are slow?")

  // Disconnect (caches position + recent messages), mutate capitalization offline, then reconnect.
  sessions.release(topic)
  assert.equal(sessions.watching(), 0)
  const upper = flipFirst("Which", "WHICH")
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(upper)

  sessions.retain(topic)
  t.after(() => sessions.release(topic))
  const afterReconnect = await sessions.snapshot(topic, {})
  assert.equal(afterReconnect.data.messages.length, 6)
  assert.equal(afterReconnect.data.messages[0].text, "WHICH tests are slow?")
})

test("Antigravity tail.total matches full read when nonempty GENERIC steps without a toolCallId precede the suffix", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ag-generic-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agConv = antigravity(root, root)
  t.after(() => agConv.close())
  const agData = join(root, ".gemini", "antigravity-cli")
  const source = antigravitySource(agData)
  const { path } = agConv

  // Build valid nonempty GENERIC (132) payloads lacking a toolCallId (field 5 -> 4 -> 1).
  const varint = (value) => {
    const out = []
    for (; value >= 0x80; value = Math.floor(value / 0x80)) out.push((value % 0x80) | 0x80)
    return [...out, value]
  }
  const pb = fields => Buffer.concat(fields.map(([field, value]) => {
    if (typeof value === "number") return Buffer.from([...varint(field * 8), ...varint(value)])
    const bytes = Array.isArray(value) ? pb(value) : Buffer.from(value)
    return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(bytes.length)]), bytes])
  }))
  const genericNoToolId = pb([[5, [[1, [[1, 1700000010]]]]], [140, [[2, [[1, "orphan output"]]]]]])
  const bomOnlyUser = pb([[5, [[1, [[1, 1700000011]]]]], [19, [[2, Buffer.from([0xef, 0xbb, 0xbf])]]]])

  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const ins = db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, 3, ?)")
  // Nonempty non-yielding steps BEFORE the requested suffix.
  ins.run(132, genericNoToolId)
  ins.run(132, Buffer.from("raw-non-proto-bytes"))
  ins.run(14, bomOnlyUser)
  agConv.add(
    antigravityStep(10, { prompt: "After orphan generic 1" }),
    antigravityStep(11, { reply: "After orphan generic 2" }),
    antigravityStep(12, { prompt: "Final prompt" }),
  )

  const fullMessages = []
  for await (const message of source.read({ sessionId: ANTIGRAVITY_ID })) fullMessages.push(message)
  assert.equal(fullMessages.length, 7)

  // Cold tail(1) and warm tails at every limit must match full read count and suffix.
  for (const limit of [1, 2, 3, 7, 20]) {
    const tailed = await source.tail(path, limit)
    assert.equal(tailed.total, fullMessages.length, `tail(${limit}).total diverged from full read`)
    assert.deepStrictEqual(tailed.messages, fullMessages.slice(-limit), `tail(${limit}).messages diverged`)
  }

  // Fresh source instance (cold cache) with limit=1 also matches exact full count.
  const coldTail1 = await antigravitySource(agData).tail(path, 1)
  assert.equal(coldTail1.total, fullMessages.length)
  assert.deepStrictEqual(coldTail1.messages, fullMessages.slice(-1))

  // Warm cache increment: appending a nonempty GENERIC without toolCallId + one real message adds +1 (not +2).
  ins.run(132, genericNoToolId)
  agConv.add(antigravityStep(13, { reply: "Final reply" }))
  const afterAppend = await source.tail(path, 1)
  assert.equal(afterAppend.total, fullMessages.length + 1)
  assert.equal(afterAppend.messages.length, 1)
  assert.equal(afterAppend.messages[0].blocks[0].text, "Final reply")
})
})

const readProcRchar = () => {
  try {
    const match = /^rchar:\s*(\d+)$/m.exec(readFileSync("/proc/self/io", "utf8"))
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

async function transcriptWatch(t, otherCount = 0) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-reconnect-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, project, claude, claudeLine } = fixtures(root)
  const others = Array.from({ length: otherCount }, (_, n) => {
    const native = `0199abcd-4444-4444-8444-${String(n).padStart(12, "0")}`
    writeFileSync(join(project, `${native}.jsonl`), claudeLine("u1", null, 0, "user", "Other session").replace(CLAUDE_ID, native))
    return `session:claude:${native}`
  })
  const events = createEventLog()
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  const id = `claude:${CLAUDE_ID}`
  const topic = `session:${id}`
  const log = countedLog(events, sessions)
  const subscribe = (seen = []) => log.subscribe(topic, event => seen.push(event.data))
  const ready = () => sessions.snapshot(topic, {})
  const stop = subscribe()
  const initial = await ready()
  const append = (n, text, role = "assistant") => appendFileSync(claude, claudeLine(`a${n}`, `a${n - 1}`, n + 2, role, text))
  const disconnect = async () => {
    append(3, "Before")
    await until(() => events.head(topic) === 1, "the first live message")
    stop()
    assert.equal(sessions.watching(), 0)
  }
  return { sessions, events, topic, id, append, subscribe, ready, disconnect, stop, initial, claude, claudeLine, others }
}

test("a reconnect delivers every missed message and the next live message once", async t => {
  const { disconnect, append, subscribe, ready } = await transcriptWatch(t)
  await disconnect()
  const missed = Array.from({ length: 51 }, (_, n) => `Away ${n}`)
  missed.forEach((text, n) => append(n + 4, text))
  const seen = []
  t.after(subscribe(seen))
  const snapshot = await ready()
  assert.deepEqual(snapshot.data.messages.map(m => m.text), missed.slice(-50))
  append(55, "After")
  await until(() => seen.some(event => event.message?.text === "After"), "the next live message")
  assert.deepEqual(seen.map(event => event.message.text), [...missed, "After"])
})

test("a reconnect from the first snapshot can resume at sequence zero", async t => {
  const { stop, initial, append, subscribe, ready } = await transcriptWatch(t)
  assert.equal(initial.seq, 0)
  stop()
  append(3, "Away")
  const seen = []
  t.after(subscribe(seen))
  await ready()
  assert.deepEqual(seen.map(event => event.message.text), ["Away"])
})

test("a reconnect resets a transcript truncated while nobody watched", async t => {
  const { disconnect, claude, claudeLine, subscribe, ready } = await transcriptWatch(t)
  await disconnect()
  writeFileSync(claude, claudeLine("u1", null, 6, "user", "Start over"))
  const seen = []
  t.after(subscribe(seen))
  const snapshot = await ready()
  assert.deepEqual(snapshot.data.messages.map(m => m.text), ["Start over"])
  assert.deepEqual(seen, [{ type: "reset", messages: snapshot.data.messages }])
})

test("a reconnect resets the transcript after 32 other sessions evict its position", async t => {
  const { disconnect, sessions, others, append, subscribe, ready } = await transcriptWatch(t, 32)
  await disconnect()
  for (const topic of others) {
    sessions.retain(topic)
    assert.ok(await sessions.snapshot(topic, {}))
    sessions.release(topic)
  }
  append(4, "Away")
  const seen = []
  t.after(subscribe(seen))
  const snapshot = await ready()
  assert.deepEqual(snapshot.data.messages.slice(-2).map(m => m.text), ["Before", "Away"])
  assert.deepEqual(seen, [{ type: "reset", messages: snapshot.data.messages }])
})

test("a second viewer joining a watched transcript does not repeat events", async t => {
  const { events, topic, append, subscribe, ready, stop } = await transcriptWatch(t)
  append(3, "Before")
  await until(() => events.head(topic) === 1, "the first live message")
  const seen = []
  t.after(subscribe(seen))
  assert.equal((await ready()).seq, 1)
  stop()
  append(4, "After")
  await until(() => seen.length, "the next live message")
  assert.deepEqual(seen.map(event => event.message.text), ["After"])
  assert.equal(events.head(topic), 2)
})

test("a send spanning a reconnect keeps missed messages, the echo and reply in order", async t => {
  const { disconnect, sessions, id, append, subscribe, events, topic } = await transcriptWatch(t)
  await disconnect()
  append(4, "Away")
  const turn = []
  const following = await sessions.follow(id, { see(message) { turn.push(message.text) } })
  t.after(() => following.stop())
  append(5, "Question", "user")
  await following.settle()
  const seen = events.read(topic, 1).events.map(event => event.data)
  t.after(subscribe(seen))
  append(6, "Answer")
  await following.settle()
  assert.deepEqual(seen.map(event => event.message.text), ["Away", "Question", "Answer"])
  assert.deepEqual(turn, ["Question", "Answer"])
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

test("backward JSONL tail matches full scan across UTF-8 splits, tools, Codex mirrors and cold watch appends", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-tail-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, project, claude, claudeLine, codex } = fixtures(root)

  // Write >1.2 MB Claude and Codex transcripts with multi-byte UTF-8, tool calls/results, and Codex mirrored user messages.
  const pad = "é✓🚀漢字".repeat(120)
  const claudeRecords = []
  for (let i = 0; i < 650; i++) {
    const role = i % 2 === 0 ? "user" : "assistant"
    const content = i % 6 === 1
      ? [{ type: "text", text: `call ${i} ${pad}` }, { type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `echo ${i} 🚀` } }]
      : i % 6 === 2
        ? [{ type: "tool_result", tool_use_id: `t${i - 1}`, content: `out ${i} ✓` }]
        : role === "user"
          ? `prompt ${i} ${pad}`
          : [{ type: "text", text: `reply ${i} ${pad}` }]
    claudeRecords.push(claudeLine(`u${i}`, i ? `u${i - 1}` : null, i, role, content))
  }
  // Add an empty line, a malformed line, and a valid trailing line without a final newline.
  const claudeTailNoNl = claudeLine("u-last", "u649", 700, "assistant", [{ type: "text", text: "trailing without newline 🚀" }]).slice(0, -1)
  writeFileSync(claude, claudeRecords.join("") + "\n{bad json\n" + claudeTailNoNl)
  assert.ok(statSync(claude).size > 1_000_000)

  const codexLines = [JSON.stringify({ timestamp: new Date(1700000000000).toISOString(), type: "session_meta", payload: { id: CODEX_ID, cwd: "/work/other" } })]
  for (let i = 0; i < 650; i++) {
    const ts = new Date(1700000000000 + i * 1000).toISOString()
    if (i % 2 === 0) {
      const text = `codex prompt ${i} ${pad}`
      // Mirrored event_msg + response_item with identical timestamp must deduplicate to one user message.
      codexLines.push(JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "user_message", message: text } }))
      codexLines.push(JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }))
    } else {
      codexLines.push(JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `codex reply ${i} ${pad}` }] } }))
    }
  }
  writeFileSync(codex, codexLines.join("\n") + "\n")
  assert.ok(statSync(codex).size > 1_000_000)

  // Unit check: tiny odd chunk size splits multi-byte UTF-8 chars, long lines and Codex mirrors across chunk boundaries.
  const fullByTool = {}
  for (const [tool, filePath, nativeId] of [["claude", claude, CLAUDE_ID], ["codex", codex, CODEX_ID]]) {
    const src = createSource(tool, { paths: [join(filePath, "..")] })
    const st = statSync(filePath)
    const full = await readSourceSessionTail(src, nativeId, { limit: 12 })
    fullByTool[tool] = full
    const fast = await readJsonlTail(tool, src, filePath, { limit: 12, endOffset: st.size, mtime: st.mtimeMs, chunkStart: 97 })
    assert.deepEqual(
      fast.messages.map(m => [m.role, m.timestamp, m.blocks]),
      full.messages.map(m => [m.role, m.timestamp, m.blocks]),
      `${tool} backward tail diverged from full scan`,
    )
  }

  // Edge cases: empty file and single line without newline.
  const emptyFile = join(project, "0199abcd-9999-4999-8999-000000000000.jsonl")
  writeFileSync(emptyFile, "")
  const claudeSrc = createSource("claude", { paths: [project] })
  assert.deepEqual(await readJsonlTail("claude", claudeSrc, emptyFile, { limit: 5, endOffset: 0, mtime: Date.now() }), { messages: [], total: 0, complete: true })
  const singleFile = join(project, "0199abcd-9999-4999-8999-000000000001.jsonl")
  writeFileSync(singleFile, claudeLine("s1", null, 1, "user", "only line 🚀").slice(0, -1))
  const singleTail = await readJsonlTail("claude", claudeSrc, singleFile, { limit: 5, endOffset: statSync(singleFile).size, mtime: Date.now(), chunkStart: 19 })
  assert.equal(singleTail.messages.length, 1)
  assert.equal(singleTail.messages[0].blocks[0].text, "only line 🚀")
  assert.equal(singleTail.complete, true)

  // Warm sessions.tail and cold watch read a bounded suffix rather than the whole >1 MB file.
  // Restore final newline on claude so subsequent appends start on a fresh line.
  appendFileSync(claude, "\n")
  const events = createEventLog()
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  await sessions.list()

  for (const [tool, id, filePath] of [
    ["claude", `claude:${CLAUDE_ID}`, claude],
    ["codex", `codex:${CODEX_ID}`, codex],
  ]) {
    const first = await sessions.tail({ id, limit: 12 })
    assert.equal(first.total, fullByTool[tool].total)
    const expected = fullByTool[tool].messages.slice(-10)
    const r0 = readProcRchar()
    const got = await sessions.tail({ id, limit: 10 })
    const r1 = readProcRchar()
    assert.equal(got.total, fullByTool[tool].total)
    assert.deepEqual(got.messages.map(m => [m.role, m.text]), expected.map(m => [m.role, m.blocks.filter(b => b.type === "text").map(b => b.text).join("\n\n")]))
    if (r0 !== null && r1 !== null) {
      assert.ok(r1 - r0 < statSync(filePath).size * 0.6, `${tool} tail read ${r1 - r0} bytes of ${statSync(filePath).size}-byte file`)
    }
  }

  // Cold watch on >1 MB Claude file delivers last 50 messages and seamlessly streams subsequent appends.
  const topic = `session:claude:${CLAUDE_ID}`
  const live = []
  events.subscribe(topic, event => live.push(event.data))
  const r0 = readProcRchar()
  sessions.retain(topic)
  t.after(() => sessions.release(topic))
  const snap = await sessions.snapshot(topic, {})
  const r1 = readProcRchar()
  assert.equal(snap.data.messages.length, 50)
  assert.equal(snap.data.messages.at(-1).text, "trailing without newline 🚀")
  if (r0 !== null && r1 !== null) {
    assert.ok(r1 - r0 < statSync(claude).size * 0.85, `cold watch read ${r1 - r0} bytes of ${statSync(claude).size}-byte file`)
  }
  appendFileSync(claude, claudeLine("u-next-1", "u-last", 701, "user", "Appended after cold watch ✓"))
  appendFileSync(claude, claudeLine("u-next-2", "u-next-1", 702, "assistant", [{ type: "text", text: "Streamed cleanly 🚀" }]))
  await until(() => live.length >= 2, "appended messages after cold watch")
  assert.equal((await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 1 })).total, fullByTool.claude.total + 2)
  assert.deepEqual(live.map(d => [d.type, d.message.role, d.message.text]), [
    ["message", "user", "Appended after cold watch ✓"],
    ["message", "assistant", "Streamed cleanly 🚀"],
  ])

  // Follow (starting at end) followed by snapshot (whole() hydrate) on >1 MB Codex file stays bounded and exact.
  const codexTopic = `session:codex:${CODEX_ID}`
  const codexFollow = await sessions.follow(`codex:${CODEX_ID}`, { see() {} })
  t.after(() => codexFollow.stop())
  const hr0 = readProcRchar()
  const codexSnap = await sessions.snapshot(codexTopic, {})
  const hr1 = readProcRchar()
  assert.equal(codexSnap.data.messages.length, 50)
  if (hr0 !== null && hr1 !== null) {
    assert.ok(hr1 - hr0 < statSync(codex).size * 0.85, `hydrate read ${hr1 - hr0} bytes of ${statSync(codex).size}-byte file`)
  }
})

test("readTail incremental 64-byte guard handles appends and falls back cleanly on rewrite or truncation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-inc-tail-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine, codex } = fixtures(root)
  const pad = "Z".repeat(800)

  // >350 KB Claude & Codex transcripts so both enter the counts cache (>256 KB).
  const cLines = []
  for (let i = 0; i < 450; i++) cLines.push(claudeLine(`c${i}`, i ? `c${i - 1}` : null, i, i % 2 === 0 ? "user" : "assistant", i % 2 === 0 ? `cp ${i} ${pad}` : [{ type: "text", text: `cr ${i} ${pad}` }]))
  writeFileSync(claude, cLines.join(""))
  assert.ok(statSync(claude).size > 350_000)

  const xLines = [JSON.stringify({ timestamp: new Date(1700000000000).toISOString(), type: "session_meta", payload: { id: CODEX_ID, cwd: "/work/other" } })]
  for (let i = 0; i < 450; i++) {
    const ts = new Date(1700000000000 + i * 1000).toISOString()
    xLines.push(JSON.stringify({ timestamp: ts, type: "response_item", payload: { type: "message", role: i % 2 === 0 ? "user" : "assistant", content: [{ type: i % 2 === 0 ? "input_text" : "output_text", text: `xp ${i} ${pad}` }] } }))
  }
  writeFileSync(codex, xLines.join("\n") + "\n")
  assert.ok(statSync(codex).size > 350_000)

  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  await sessions.list()

  // Warm counts cache for both.
  assert.equal((await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 5 })).total, 450)
  assert.equal((await sessions.tail({ id: `codex:${CODEX_ID}`, limit: 5 })).total, 450)

  // Small append on Claude & Codex takes the incremental 64-byte guard path (reads far less than full file).
  appendFileSync(claude, claudeLine("c450", "c449", 450, "user", "Incremental Claude 1") + claudeLine("c451", "c450", 451, "assistant", [{ type: "text", text: "Incremental Claude 2" }]))
  const r0 = readProcRchar()
  const cApp = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 3 })
  const r1 = readProcRchar()
  assert.equal(cApp.total, 452)
  assert.deepEqual(cApp.messages.slice(-2).map(m => m.text), ["Incremental Claude 1", "Incremental Claude 2"])
  if (r0 !== null && r1 !== null) assert.ok(r1 - r0 < statSync(claude).size * 0.85, `Claude incremental tail read ${r1 - r0} of ${statSync(claude).size}`)

  appendFileSync(codex, JSON.stringify({ timestamp: new Date(1700000900000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Incremental Codex 1" }] } }) + "\n")
  const xr0 = readProcRchar()
  const xApp = await sessions.tail({ id: `codex:${CODEX_ID}`, limit: 2 })
  const xr1 = readProcRchar()
  assert.equal(xApp.total, 451)
  assert.equal(xApp.messages.at(-1).text, "Incremental Codex 1")
  if (xr0 !== null && xr1 !== null) assert.ok(xr1 - xr0 < statSync(codex).size * 0.85, `Codex incremental tail read ${xr1 - xr0} of ${statSync(codex).size}`)

  // Trailing line without newline, then newline + another line: must neither double-count nor miss.
  appendFileSync(claude, claudeLine("c452", "c451", 452, "user", "No newline yet").slice(0, -1))
  assert.equal((await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 2 })).total, 453)
  appendFileSync(claude, "\n" + claudeLine("c453", "c452", 453, "assistant", [{ type: "text", text: "After newline" }]))
  const afterNl = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 2 })
  assert.equal(afterNl.total, 454)
  assert.deepEqual(afterNl.messages.map(m => m.text), ["No newline yet", "After newline"])

  // Bad condition 1: in-place rewrite mutating the tail guard bytes AND growing file size -> invalidates guard -> full scan.
  const rewritten = cLines.slice(0, 440).join("") + claudeLine("rw1", null, 500, "user", "Rewritten bigger " + "Q".repeat(20_000))
  writeFileSync(claude, rewritten)
  assert.ok(statSync(claude).size > 350_000)
  const afterRewrite = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 2 })
  assert.equal(afterRewrite.total, 441)
  assert.ok(afterRewrite.messages.at(-1).text.startsWith("Rewritten bigger"))

  // Bad condition 2: truncation -> invalidates cache -> full scan.
  writeFileSync(claude, cLines.slice(0, 5).join(""))
  const afterTrunc = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 10 })
  assert.equal(afterTrunc.total, 5)
  assert.equal(afterTrunc.messages.length, 5)
})

test("lookUp batches mixed cached/uncached IDs across tools with one T3 query, duplicate order and invalid_request checks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-lookup-batch-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, project, claudeLine, codex } = fixtures(root)
  const agConv = antigravity(where.home, root)
  t.after(() => agConv.close())

  // Add older (>30d) uncached sessions across Claude, Codex and Antigravity.
  const oldDate = new Date(Date.now() - 30 * DAY)
  const oldClaudeId = "0199abcd-aaaa-4aaa-8aaa-000000000001"
  const oldClaudeFile = join(project, `${oldClaudeId}.jsonl`)
  writeFileSync(oldClaudeFile, claudeLine("oc1", null, 0, "user", "Older Claude prompt").replace(CLAUDE_ID, oldClaudeId))
  utimesSync(oldClaudeFile, oldDate, oldDate)

  const oldCodexId = "0199abcd-bbbb-4bbb-8bbb-000000000002"
  const oldCodexFile = join(codex, "..", `rollout-2026-11-01T10-00-00-${oldCodexId}.jsonl`)
  writeFileSync(oldCodexFile,
    JSON.stringify({ timestamp: new Date(1700000000000).toISOString(), type: "session_meta", payload: { id: oldCodexId, cwd: "/work/old-codex" } }) + "\n" +
    JSON.stringify({ timestamp: new Date(1700000001000).toISOString(), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Older Codex prompt" }] } }) + "\n",
  )
  utimesSync(oldCodexFile, oldDate, oldDate)

  const agData = join(where.home, ".gemini", "antigravity-cli")
  const oldAgId = "0199abcd-cccc-4ccc-8ccc-000000000003"
  const oldAgFile = join(agData, "conversations", `${oldAgId}.db`)
  copyFileSync(agConv.path, oldAgFile)
  utimesSync(oldAgFile, oldDate, oldDate)
  const sumDb = new DatabaseSync(join(agData, "conversation_summaries.db"))
  sumDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, NULL)").run(oldAgId, "Older Antigravity title", JSON.stringify([`file://${root}/old-ag`]))
  sumDb.close()

  // Link the uncached Claude and Codex sessions to T3 threads.
  const t3Dir = join(where.home, ".t3")
  const t3Db = new DatabaseSync(join(t3Dir, "userdata", "statev2.sqlite"))
  t3Db.exec(`
    INSERT INTO orchestration_v2_projection_threads VALUES ('thread-old-claude', 'Old Claude Thread', NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('thread-old-codex', 'Old Codex Thread', NULL);
    INSERT INTO orchestration_v2_projection_runs VALUES ('run-oc', 'thread-old-claude', 1, 'pt-oc', 'completed');
    INSERT INTO orchestration_v2_projection_runs VALUES ('run-ox', 'thread-old-codex', 1, 'pt-ox', 'completed');
  `)
  t3Db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt-oc', 'thread-old-claude', '2026-11-01T10:00:00Z', ?)").run(JSON.stringify({ nativeThreadRef: { nativeId: oldClaudeId } }))
  t3Db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt-ox', 'thread-old-codex', '2026-11-01T10:00:00Z', ?)").run(JSON.stringify({ nativeThreadRef: { nativeId: oldCodexId } }))
  t3Db.close()

  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir, sendable: () => null })
  t.after(() => sessions.close())

  // Warm recent cache (only recent sessions are in cache.byId).
  const recentIds = (await sessions.list({ limit: 50 })).sessions.map(s => s.id)
  assert.ok(recentIds.includes(`claude:${CLAUDE_ID}`))
  assert.ok(!recentIds.includes(`claude:${oldClaudeId}`))
  assert.ok(!recentIds.includes(`codex:${oldCodexId}`))
  assert.ok(!recentIds.includes(`antigravity:${oldAgId}`))

  let t3Queries = 0
  const origPrepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql, ...rest) {
    if (typeof sql === "string" && sql.includes("orchestration_v2_projection_provider_threads")) t3Queries += 1
    return origPrepare.call(this, sql, ...rest)
  })

  // Mixed cached + uncached across Claude/Codex/Antigravity + duplicates + missing ID.
  const requested = [
    `codex:${oldCodexId}`,
    `claude:${CLAUDE_ID}`,
    `antigravity:${oldAgId}`,
    `claude:${oldClaudeId}`,
    "codex:missing",
    `claude:${CLAUDE_ID}`,
    `codex:${oldCodexId}`,
  ]
  const res = await sessions.list({ ids: requested })
  assert.equal(t3Queries, 1, `expected 1 batched t3Threads query, saw ${t3Queries}`)
  assert.deepEqual(res.sessions.map(s => [s.id, s.title, s.t3?.threadId]), [
    [`codex:${oldCodexId}`, "Older Codex prompt", "thread-old-codex"],
    [`claude:${CLAUDE_ID}`, "Count the files in the demo folder", "thread-1"],
    [`antigravity:${oldAgId}`, "Older Antigravity title", undefined],
    [`claude:${oldClaudeId}`, "Older Claude prompt", "thread-old-claude"],
    [`claude:${CLAUDE_ID}`, "Count the files in the demo folder", "thread-1"],
    [`codex:${oldCodexId}`, "Older Codex prompt", "thread-old-codex"],
  ])
  assert.ok(res.sessions.every(s => !("path" in s)))

  // Antigravity can rename a session without touching the conversation file.
  const summaries = new DatabaseSync(join(agData, "conversation_summaries.db"))
  summaries.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("Renamed", oldAgId)
  summaries.close()
  const agId = `antigravity:${oldAgId}`
  assert.equal((await sessions.list({ ids: [agId] })).sessions[0].title, "Renamed")
  assert.equal((await sessions.entry(agId)).title, "Renamed")

  // Warm repeat lookup of cached-only IDs makes 0 T3 queries and preserves duplicate order.
  t3Queries = 0
  const cachedOnly = await sessions.list({ ids: [`codex:${CODEX_ID}`, `claude:${CLAUDE_ID}`, `codex:${CODEX_ID}`] })
  assert.equal(t3Queries, 0)
  assert.deepEqual(cachedOnly.sessions.map(s => s.id), [`codex:${CODEX_ID}`, `claude:${CLAUDE_ID}`, `codex:${CODEX_ID}`])

  // Editing an older session updates its stat signature and refreshes its cached summary.
  writeFileSync(oldClaudeFile, claudeLine("oc1", null, 0, "user", "Updated older Claude prompt").replace(CLAUDE_ID, oldClaudeId))
  utimesSync(oldClaudeFile, new Date(Date.now() - 29 * DAY), new Date(Date.now() - 29 * DAY))
  const refreshed = await sessions.list({ ids: [`claude:${oldClaudeId}`] })
  assert.equal(refreshed.sessions[0].title, "Updated older Claude prompt")

  // Invalid ID mixed with valid cached IDs still throws invalid_request.
  await assert.rejects(sessions.list({ ids: [`claude:${CLAUDE_ID}`, "not-a-valid-id"] }), { code: "invalid_request" })
})

test("readTail stat-validated LRU caches .jsonl and .jsonl.zst tails, handles larger limits, edits and caller mutations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-tail-cache-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, claude, claudeLine, codex } = fixtures(root)

  const makeClaude = (count, tag) => Array.from({ length: count }, (_, i) =>
    claudeLine(`m${i}`, i ? `m${i - 1}` : null, i, i % 2 === 0 ? "user" : "assistant",
      i % 2 === 0 ? `${tag} prompt ${i}` : [{ type: "text", text: `${tag} reply ${i}` }]),
  ).join("")

  const zstId = "0199abcd-dddd-4ddd-8ddd-000000000004"
  const zstFile = join(codex, "..", `rollout-2026-12-16T12-00-00-${zstId}.jsonl.zst`)
  const makeCodexZst = (count, tag) => {
    const lines = [JSON.stringify({ timestamp: new Date(1700000000000).toISOString(), type: "session_meta", payload: { id: zstId, cwd: "/work/zst" } })]
    for (let i = 0; i < count; i++) {
      const ts = new Date(1700000000000 + (i + 1) * 1000).toISOString()
      lines.push(JSON.stringify({
        timestamp: ts,
        type: "response_item",
        payload: { type: "message", role: i % 2 === 0 ? "user" : "assistant", content: [{ type: i % 2 === 0 ? "input_text" : "output_text", text: `${tag} zst ${i}` }] },
      }))
    }
    return zstdCompressSync(Buffer.from(lines.join("\n") + "\n"))
  }

  // Bad condition: same-ms equal-length in-place edit right after write must not serve stale cached content.
  writeFileSync(claude, makeClaude(6, "racy-a"))
  writeFileSync(zstFile, makeCodexZst(6, "v1"))
  const sessions = createSessions({ sources: sessionSources(env, where), events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  await sessions.list()

  const racy1 = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 3 })
  assert.equal(racy1.messages.at(-1).text, "racy-a reply 5")
  writeFileSync(claude, makeClaude(6, "racy-b"))
  const racy2 = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 3 })
  assert.equal(racy2.messages.at(-1).text, "racy-b reply 5")

  // Wait past TAIL_RACY_MS so both files settle on disk.
  await new Promise(resolve => setTimeout(resolve, 35))

  for (const [id, filePath, expectedLast3, expectedLast6] of [
    [`claude:${CLAUDE_ID}`, claude, ["racy-b reply 3", "racy-b prompt 4", "racy-b reply 5"], ["racy-b prompt 0", "racy-b reply 1", "racy-b prompt 2", "racy-b reply 3", "racy-b prompt 4", "racy-b reply 5"]],
    [`codex:${zstId}`, zstFile, ["v1 zst 3", "v1 zst 4", "v1 zst 5"], ["v1 zst 0", "v1 zst 1", "v1 zst 2", "v1 zst 3", "v1 zst 4", "v1 zst 5"]],
  ]) {
    const first = await sessions.tail({ id, limit: 3 })
    assert.equal(first.total, 6)
    assert.deepEqual(first.messages.map(m => m.text), expectedLast3)

    // Mutating the array returned by the initial miss must not corrupt the cached entry.
    first.messages[0].text = "CORRUPTED"
    first.messages.pop()
    first.messages.push({ role: "user", at: 0, text: "CORRUPTED", tools: [], results: [] })

    // Warm repeat hit at same and smaller limits reads 0 bytes of the transcript (only /proc/self/io overhead).
    const p0 = readProcRchar()
    const p1 = readProcRchar()
    const procOverhead = p0 !== null && p1 !== null ? p1 - p0 : null
    const r0 = readProcRchar()
    const hitSame = await sessions.tail({ id, limit: 3 })
    const hitSmaller = await sessions.tail({ id, limit: 2 })
    const r1 = readProcRchar()
    assert.deepEqual(hitSame.messages.map(m => m.text), expectedLast3)
    assert.deepEqual(hitSmaller.messages.map(m => m.text), expectedLast3.slice(-2))
    if (r0 !== null && r1 !== null && procOverhead !== null) {
      assert.ok(r1 - r0 <= procOverhead + 64 && r1 - r0 < statSync(filePath).size, `${id} (${filePath}) read ${r1 - r0} bytes on tail cache hit (proc overhead ${procOverhead})`)
    }

    // Mutating the array returned by a cache hit must not corrupt subsequent hits.
    hitSame.messages[0].tools.push({ name: "CORRUPTED" })
    assert.deepEqual((await sessions.tail({ id, limit: 3 })).messages[0].tools, [])
    hitSame.messages.reverse()
    hitSame.messages.length = 0
    assert.deepEqual((await sessions.tail({ id, limit: 3 })).messages.map(m => m.text), expectedLast3)

    // Requesting a larger limit recomputes cleanly and updates the cached entry.
    const larger = await sessions.tail({ id, limit: 6 })
    assert.equal(larger.total, 6)
    assert.deepEqual(larger.messages.map(m => m.text), expectedLast6)
    const r2 = readProcRchar()
    const hitAfterLarger = await sessions.tail({ id, limit: 5 })
    const r3 = readProcRchar()
    assert.deepEqual(hitAfterLarger.messages.map(m => m.text), expectedLast6.slice(-5))
    if (r2 !== null && r3 !== null && procOverhead !== null) {
      assert.ok(r3 - r2 <= procOverhead + 64 && r3 - r2 < statSync(filePath).size, `${id} read ${r3 - r2} bytes after updating cache to larger limit (proc overhead ${procOverhead})`)
    }
  }

  // Appending to .jsonl and rewriting .jsonl.zst invalidate the cache immediately.
  appendFileSync(claude, claudeLine("m6", "m5", 6, "user", "Appended after cache"))
  const claudeAfterAppend = await sessions.tail({ id: `claude:${CLAUDE_ID}`, limit: 2 })
  assert.equal(claudeAfterAppend.total, 7)
  assert.deepEqual(claudeAfterAppend.messages.map(m => m.text), ["racy-b reply 5", "Appended after cache"])

  writeFileSync(zstFile, makeCodexZst(7, "v2"))
  const zstAfterEdit = await sessions.tail({ id: `codex:${zstId}`, limit: 2 })
  assert.equal(zstAfterEdit.total, 7)
  assert.deepEqual(zstAfterEdit.messages.map(m => m.text), ["v2 zst 5", "v2 zst 6"])
})

test("Antigravity tail caches settled decoded messages, invalidates on summaries or DB edits, refreshes larger limits, guards racy mtimes, and isolates copies", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ag-tail-cache-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const conversation = antigravity(where.home, root)
  t.after(() => conversation.close())
  conversation.add(
    antigravityStep(4, { prompt: "Fifth prompt" }),
    antigravityStep(5, { reply: "Sixth reply", calls: [["tc-6", "Read", '{"file":"a.txt"}']] }),
  )
  const agData = join(where.home, ".gemini", "antigravity-cli")
  const summaryPath = join(agData, "conversation_summaries.db")
  const sumDb = new DatabaseSync(summaryPath)
  t.after(() => sumDb.close())
  sumDb.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("Initial summary title", ANTIGRAVITY_ID)
  const { path } = conversation

  const realNow = Date.now
  let clockOffset = 0
  t.mock.method(Date, "now", () => realNow() + clockOffset)

  const sources = sessionSources(env, where)
  const source = sources.antigravity
  const sessions = createSessions({ sources, events: createEventLog(), recorder: createSpanRecorder({ sink() {} }), logger: quiet, t3Dir: join(where.home, ".t3"), sendable: () => null })
  t.after(() => sessions.close())
  await sessions.list()

  const db = new DatabaseSync(path)
  t.after(() => db.close())

  // 1. Racy-mtime guard: immediate equal-length edit right after creation must NOT serve stale cached messages.
  const racy1 = await source.tail(path, 6)
  assert.equal(racy1.total, 6)
  assert.equal(racy1.messages[0].blocks[0].text, "Which tests are slow?")
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(antigravityStep(0, { prompt: "WHICH tests are slow?" })[1])
  const racy2 = await source.tail(path, 6)
  assert.equal(racy2.messages[0].blocks[0].text, "WHICH tests are slow?")

  // 2. Settled cache hit: advance clock past RACY_MS (2s), warm cache at limit=3, then verify 0-byte reads on hits.
  clockOffset = 5_000
  const warmed = await source.tail(path, 3)
  assert.equal(warmed.total, 6)
  assert.equal(warmed.messages.length, 3)
  assert.equal(warmed.messages[0].context?.title, "Initial summary title")

  // Mutating the initial result must not corrupt the cached entry.
  warmed.messages[0].blocks[0].text = "MUTATED"
  warmed.messages[0].context.title = "MUTATED"
  warmed.messages.pop()

  const p0 = readProcRchar()
  const p1 = readProcRchar()
  const procOverhead = p0 !== null && p1 !== null ? p1 - p0 : null

  const r0 = readProcRchar()
  const hitSame = await source.tail(path, 3)
  const hitSmaller = await source.tail(path, 2)
  const shapedHit = await sessions.tail({ id: `antigravity:${ANTIGRAVITY_ID}`, limit: 3 })
  const r1 = readProcRchar()

  assert.equal(hitSame.total, 6)
  assert.equal(hitSame.messages.length, 3)
  assert.equal(hitSame.messages[0].context?.title, "Initial summary title")
  assert.notEqual(hitSame.messages[0].blocks[0].text, "MUTATED")
  assert.deepEqual(hitSmaller.messages.map(m => m.blocks[0].text), hitSame.messages.slice(-2).map(m => m.blocks[0].text))
  assert.equal(shapedHit.total, 6)
  assert.equal(shapedHit.messages.length, 3)
  assert.equal(shapedHit.messages[2].text, "Sixth reply")
  assert.equal(shapedHit.messages[2].tools[0].name, "Read")
  if (r0 !== null && r1 !== null && procOverhead !== null) {
    assert.ok(r1 - r0 <= procOverhead + 64 && r1 - r0 < statSync(path).size, `antigravity tail cache hit read ${r1 - r0} bytes (proc overhead ${procOverhead})`)
  }

  // 3. Defensive copy isolation on both source.tail() and sessions.tail() cache hits.
  hitSame.messages[0].blocks[0].text = "CORRUPTED"
  hitSame.messages[0].context.title = "CORRUPTED"
  shapedHit.messages[2].tools.push({ id: "bad", name: "BAD", input: "" })
  shapedHit.messages.reverse()
  const afterMutate = await source.tail(path, 3)
  assert.equal(afterMutate.messages[0].context?.title, "Initial summary title")
  assert.notEqual(afterMutate.messages[0].blocks[0].text, "CORRUPTED")
  const shapedAfterMutate = await sessions.tail({ id: `antigravity:${ANTIGRAVITY_ID}`, limit: 3 })
  assert.equal(shapedAfterMutate.messages[2].tools.length, 1)
  assert.equal(shapedAfterMutate.messages[2].text, "Sixth reply")

  // 4. Larger limit refreshes the cache and serves subsequent smaller hits from cache.
  const larger = await source.tail(path, 6)
  assert.equal(larger.total, 6)
  assert.equal(larger.messages.length, 6)
  assert.equal(larger.messages[0].blocks[0].text, "WHICH tests are slow?")
  const r2 = readProcRchar()
  const hitFive = await source.tail(path, 5)
  const r3 = readProcRchar()
  assert.equal(hitFive.messages.length, 5)
  assert.deepEqual(hitFive.messages.map(m => m.blocks[0].text), larger.messages.slice(-5).map(m => m.blocks[0].text))
  if (r2 !== null && r3 !== null && procOverhead !== null) {
    assert.ok(r3 - r2 <= procOverhead + 64 && r3 - r2 < statSync(path).size, `antigravity tail larger-limit cache hit read ${r3 - r2} bytes`)
  }

  // 5. conversation_summaries.db edit invalidates cached decoded messages immediately (including while racy).
  clockOffset = 0
  sumDb.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("Renamed title v1", ANTIGRAVITY_ID)
  const afterSum1 = await source.tail(path, 3)
  assert.equal(afterSum1.messages[0].context?.title, "Renamed title v1")
  sumDb.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run("Renamed title v2", ANTIGRAVITY_ID)
  const afterSum2 = await source.tail(path, 3)
  assert.equal(afterSum2.messages[0].context?.title, "Renamed title v2")

  // 6. Settled after summary update, then conversation DB append invalidates cache and resume() still checks prefix CRC.
  clockOffset = 5_000
  const settledSum = await source.tail(path, 3)
  assert.equal(settledSum.messages[0].context?.title, "Renamed title v2")
  conversation.add(antigravityStep(6, { prompt: "Seventh prompt" }))
  const afterAppend = await source.tail(path, 2)
  assert.equal(afterAppend.total, 7)
  assert.equal(afterAppend.messages[1].blocks[0].text, "Seventh prompt")

  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1").run(antigravityStep(0, { prompt: "which tests are slow?" })[1])
  const resumed = await source.resume(path, { position: afterAppend.position })
  assert.equal(resumed.restarted, true)
  assert.equal(resumed.messages[0].blocks[0].text, "which tests are slow?")
})

test("Antigravity WAL rightmost spine fast-path reads <5% on live appends, catches 1-bit early edits, handles checkpoint/salt fallback, and settles tailCache at TAIL_RACY_MS", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-ag-wal-spine-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agConv = antigravity(root, root)
  agConv.close()
  const agData = join(root, ".gemini", "antigravity-cli")
  const source = antigravitySource(agData)
  const { path } = agConv

  // Populate a multi-page (~3.5 MB, >850 pages) WAL DB so B-tree depth >= 2.
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const ins = db.prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, 3, ?)")
  const pad = "A".repeat(1600)
  db.exec("BEGIN")
  for (let i = 0; i < 2000; i++) {
    const [type, payload] = antigravityStep(10 + i, i % 2 === 0 ? { prompt: `Step ${i} ${pad}` } : { reply: `Reply ${i} ${pad}` })
    ins.run(type, payload)
  }
  db.exec("COMMIT")
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  const dbSize = statSync(path).size
  assert.ok(dbSize > 2_500_000, `expected >2.5 MB multi-page DB, got ${dbSize}`)

  // 1. TAIL_RACY_MS = 20: bypasses cache within <20ms, hits tailCache within 50ms of a write (0-byte read).
  const [freshType, freshPayload] = antigravityStep(3000, { prompt: "Racy check alpha" })
  ins.run(freshType, freshPayload)
  const racy1 = await source.tail(path, 5)
  assert.equal(racy1.messages.at(-1).blocks[0].text, "Racy check alpha")
  const lastRowIdx = db.prepare("SELECT MAX(idx) AS m FROM steps").get().m
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(antigravityStep(3000, { prompt: "Racy check ALPHA" })[1], lastRowIdx)
  const racy2 = await source.tail(path, 5)
  assert.equal(racy2.messages.at(-1).blocks[0].text, "Racy check ALPHA")

  await new Promise(resolve => setTimeout(resolve, 40))
  const warmed = await source.tail(path, 5)
  assert.equal(warmed.messages.at(-1).blocks[0].text, "Racy check ALPHA")
  const p0 = readProcRchar()
  const p1 = readProcRchar()
  const procOverhead = p0 !== null && p1 !== null ? p1 - p0 : null
  const t0 = readProcRchar()
  const warmHit = await source.tail(path, 5)
  const t1 = readProcRchar()
  assert.equal(warmHit.total, warmed.total)
  assert.equal(warmHit.messages.at(-1).blocks[0].text, "Racy check ALPHA")
  if (t0 !== null && t1 !== null && procOverhead !== null) {
    assert.ok(t1 - t0 <= procOverhead + 64, `tail() at ~45ms missed tailCache and read ${t1 - t0} bytes`)
  }

  // 2. Live WAL appends (including across a rightmost leaf page split) read <5% of total DB bytes!
  let pos = warmHit.position
  for (let i = 0; i < 6; i++) {
    const [tType, tPayload] = antigravityStep(3100 + i, { prompt: `Live append ${i} ${"B".repeat(1600)}` })
    ins.run(tType, tPayload)
    const r0 = readProcRchar()
    const res = await source.resume(path, { position: pos })
    const r1 = readProcRchar()
    assert.equal(res.restarted, false, `live append ${i} unexpectedly restarted`)
    assert.equal(res.messages.length, 1)
    assert.ok(res.messages[0].blocks[0].text.startsWith(`Live append ${i}`))
    if (r0 !== null && r1 !== null) {
      assert.ok(r1 - r0 < dbSize * 0.05, `live append ${i} read ${r1 - r0} bytes (${((r1 - r0) / dbSize * 100).toFixed(2)}%) of ${dbSize}-byte DB`)
    }
    pos = res.position
  }

  // 3. Bad condition: 1-bit equal-length mutation on step 1 AND step 5 MUST fall back and return restarted: true.
  for (const targetIdx of [1, 5]) {
    const orig = db.prepare("SELECT step_payload FROM steps WHERE idx = ?").get(targetIdx).step_payload
    const flipped = Buffer.from(orig)
    const charPos = targetIdx === 1 ? flipped.indexOf(Buffer.from("Which")) : flipped.indexOf(Buffer.from("Step 0"))
    assert.ok(charPos >= 0)
    flipped[charPos] ^= 0x20 // flip ASCII case bit (exact equal byte length, 1-bit delta)
    db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(flipped, targetIdx)
    const mutated = await source.resume(path, { position: pos })
    assert.equal(mutated.restarted, true, `1-bit edit on idx=${targetIdx} was missed!`)
    assert.equal(mutated.messages.length, warmHit.total + 6)
    if (targetIdx === 1) assert.equal(mutated.messages[0].blocks[0].text, "which tests are slow?")
    else assert.ok(mutated.messages[4].blocks[0].text.startsWith("step 0"))
    pos = mutated.position
  }

  // 4. Bad condition: 1-bit equal-length mutation on the rightmost leaf (in spinePages) is caught by suffix CRC.
  const latestIdx = db.prepare("SELECT MAX(idx) AS m FROM steps").get().m
  const lastOrig = db.prepare("SELECT step_payload FROM steps WHERE idx = ?").get(latestIdx).step_payload
  const lastFlipped = Buffer.from(lastOrig)
  const lp = lastFlipped.indexOf(Buffer.from("Live"))
  assert.ok(lp >= 0)
  lastFlipped[lp] ^= 0x20
  db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(lastFlipped, latestIdx)
  const tailMutated = await source.resume(path, { position: pos })
  assert.equal(tailMutated.restarted, true, "1-bit edit on rightmost leaf was missed!")
  assert.ok(tailMutated.messages.at(-1).blocks[0].text.startsWith("live append 5"))
  pos = tailMutated.position

  // 5. Bad condition: WAL checkpoint + salt rotation falls back cleanly, then rebuilds spine for next append (<5%).
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  ins.run(...antigravityStep(3200, { prompt: "After checkpoint 1" }))
  const afterCkpt = await source.resume(path, { position: pos })
  assert.equal(afterCkpt.restarted, false)
  assert.deepEqual(afterCkpt.messages.map(m => m.blocks[0].text), ["After checkpoint 1"])
  pos = afterCkpt.position

  ins.run(...antigravityStep(3201, { prompt: "After checkpoint 2 fast" }))
  const c0 = readProcRchar()
  const fastAfterCkpt = await source.resume(path, { position: pos })
  const c1 = readProcRchar()
  assert.equal(fastAfterCkpt.restarted, false)
  assert.deepEqual(fastAfterCkpt.messages.map(m => m.blocks[0].text), ["After checkpoint 2 fast"])
  if (c0 !== null && c1 !== null) {
    assert.ok(c1 - c0 < dbSize * 0.05, `post-checkpoint append read ${c1 - c0} bytes of ${dbSize}-byte DB`)
  }
  pos = fastAfterCkpt.position

  // 6. Bad condition: non-WAL journal mode falls back cleanly.
  db.exec("PRAGMA journal_mode = DELETE")
  ins.run(...antigravityStep(3202, { prompt: "Non-WAL append" }))
  const nonWal = await source.resume(path, { position: pos })
  assert.equal(nonWal.restarted, false)
  assert.deepEqual(nonWal.messages.map(m => m.blocks[0].text), ["Non-WAL append"])
})

test("Antigravity spine inspection preserves another SQLite reader's shared lock", { skip: process.platform === "win32" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-ag-lock-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = antigravity(root, root)
  fixture.close()
  const reader = new DatabaseSync(fixture.path)
  try {
    reader.exec("BEGIN; SELECT * FROM steps")
    await antigravitySource(join(root, ".gemini", "antigravity-cli")).tail(fixture.path)
    const probe = await run(process.execPath, ["-e", `
      const db = new (require("node:sqlite").DatabaseSync)(process.argv[1])
      try {
        db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE")
        console.log("exclusive")
      } catch (error) {
        if (error.errcode !== 5) throw error
        console.log("busy")
      } finally {
        db.close()
      }
    `, fixture.path])
    assert.equal(probe.stdout.trim(), "busy")
  } finally {
    reader.close()
  }
})

test("Antigravity checks edits committed between stat and the first snapshot query", async t => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-ag-snapshot-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = antigravity(root, root)
  t.after(() => fixture.close())
  const { path } = fixture
  const writer = new DatabaseSync(path)
  t.after(() => writer.close())
  for (let i = 0; i < 30; i++) fixture.add(antigravityStep(i + 10, { prompt: "x".repeat(1500) }))
  const source = antigravitySource(join(root, ".gemini", "antigravity-cli"))
  const edit = writer.prepare("UPDATE steps SET step_payload = ? WHERE idx = 1")
  for (const method of ["tail", "resume"]) {
    const { position } = await source.tail(path)
    fixture.add(antigravityStep(50, { prompt: "before stat" }))
    const prepare = DatabaseSync.prototype.prepare
    const hook = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
      hook.mock.restore()
      edit.run(antigravityStep(0, { prompt: method })[1])
      fixture.add(antigravityStep(51, { prompt: "after stat" }))
      return prepare.call(this, sql)
    })
    if (method === "resume") {
      const result = await source.resume(path, { position })
      assert.equal(result.restarted, true)
      assert.equal(result.messages[0].blocks[0].text, method)
    } else {
      const result = await source.tail(path)
      const fresh = await antigravitySource(join(root, ".gemini", "antigravity-cli")).tail(path)
      assert.equal(result.position, fresh.position)
    }
    assert.equal(hook.mock.callCount(), 1)
  }
})

test("a service installed with the old Drop reader keeps serving, stops polling and leaves its files alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-old-drop-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where } = fixtures(root)
  const asked = []
  const site = createHttpServer((req, res) => {
    asked.push(req.url)
    res.writeHead(404).end()
  }).listen(0, "127.0.0.1")
  await once(site, "listening")
  t.after(() => site.close())
  const origin = `http://127.0.0.1:${site.address().port}`
  const app = join(where.data, "drop", "apps", encodeURIComponent(origin))
  mkdirSync(app, { recursive: true })
  const token = JSON.stringify({ origin, resource: `${origin}/api/agent/feed`, clientId: "c", tokenEndpoint: `${origin}/token`, accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 })
  writeFileSync(join(app, "token.json"), token, { mode: 0o600 })
  writeFileSync(join(app, "settings.json"), JSON.stringify({ enabled: true, starts: false }), { mode: 0o600 })

  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--port", String(await freePort()), "--connect-port", String(await freePort())], { env })
  t.after(() => child.kill("SIGKILL"))
  let output = ""
  child.stdout.on("data", chunk => { output += chunk })
  child.stderr.on("data", chunk => { output += chunk })
  await until(() => output.includes("Serving agent sessions"), "serve to start")
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.deepEqual(asked, [])
  assert.doesNotMatch(output, /poll_failed/)
  assert.equal(readFileSync(join(app, "token.json"), "utf8"), token)

  const stopping = Date.now()
  child.kill("SIGTERM")
  const [code] = await once(child, "exit")
  assert.equal(code, 0)
  assert.ok(Date.now() - stopping < 5000)
})

test("everyplace drop points to Drop's own setup page", async () => {
  await assert.rejects(main(["drop", "status"], {}), /https:\/\/drop\.vitehub\.dev\/docs\/mentions/)
})
