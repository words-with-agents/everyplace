import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { isHostError } from "fleetlink"
import { createSpanRecorder, newTrace } from "fleetlink/trace"
import { claudePool } from "../cli/src/files.mjs"
import { startLink } from "../cli/src/link.mjs"
import { createSender } from "../cli/src/link-send.mjs"
import { CLAUDE_ID, CODEX_ID, SITE, at, cli, fixtures, freePort, line, pairDevice, until } from "./link-fixtures.mjs"

const PLAIN_ID = "0199abcd-3333-4333-8333-333333333333"
const SIGNED_OUT_ID = "0199abcd-4444-4444-8444-444444444444"
const SHARED_ID = "0199abcd-5555-4555-8555-555555555555"
const HOSTILE = "-p --help \"double\" 'single' $(touch pwned) `touch pwned` ; echo $HOME\nsecond line\n\tünïcödé ✓"

/** One script for `t3`, `claude`, the pool's `auto.mjs` and `codex`: records argv, stdin and cwd, then writes the turn into the transcript. */
const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
const tool = basename(process.argv[1])
const args = process.argv.slice(2)
const stdin = readFileSync(0)
const env = process.env
// Publish complete records so polling never reads a partial JSON file.
const log = join(env.FAKE_LOG, tool + "-" + process.pid + ".json")
writeFileSync(log + ".tmp", JSON.stringify({ tool, args, stdin: stdin.toString("base64"), cwd: process.cwd(), config: env.CLAUDE_CONFIG_DIR ?? null, pid: process.pid }))
renameSync(log + ".tmp", log)
const target = tool === "t3" ? args[4] : tool === "codex" ? args.at(-2) : args[args.indexOf("--resume") + 1]
const { path, format, session, cwd } = JSON.parse(env.FAKE_TRANSCRIPTS)[target]
const now = new Date().toISOString()
const record = (role, text) => format === "codex"
  ? { timestamp: now, type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } }
  : { sessionId: session, cwd, version: "2.0.0", type: role, uuid: role + process.pid, parentUuid: null, timestamp: now, message: { role, content: role === "user" ? text : [{ type: "text", text }] } }
appendFileSync(path, JSON.stringify(record("user", stdin.toString("utf8"))) + "\\n")
while (tool !== "t3" && existsSync(env.FAKE_HOLD)) await new Promise(resolve => setTimeout(resolve, 25))
appendFileSync(path, JSON.stringify(record("assistant", "pong")) + "\\n")
`

function setup(root) {
  const work = join(root, "work")
  const base = fixtures(root, work)
  const { env, where, project, claude, codex } = base
  for (const folder of ["demo", "other"]) mkdirSync(join(work, folder), { recursive: true })
  const account = join(claudePool(where.home, env), "claude", "work")
  copyFileSync(new URL("../packages/teleproxy/src/claude-launch.mjs", import.meta.url), join(account, "launch.mjs"))
  chmodSync(join(account, "launch.mjs"), 0o700)
  const plain = join(project, `${PLAIN_ID}.jsonl`)
  const claudeRecord = (id, uuid, role, content) => line({ sessionId: id, cwd: join(work, "demo"), version: "2.0.0", type: role, uuid, parentUuid: null, timestamp: at(0), message: { role, content } })
  writeFileSync(plain, claudeRecord(PLAIN_ID, "p1", "user", "Plain session"))
  const signedOut = join(claudePool(where.home, env), "claude", "gone", "projects", "-work-demo")
  mkdirSync(signedOut, { recursive: true })
  writeFileSync(join(signedOut, `${SIGNED_OUT_ID}.jsonl`), claudeRecord(SIGNED_OUT_ID, "s1", "user", "Signed out"))
  // An account that links its `projects` to the home folder, as `teleproxy claude --launcher` leaves it.
  const linked = join(claudePool(where.home, env), "claude", "linked")
  const shared = join(where.home, ".claude", "projects", "-work-demo", `${SHARED_ID}.jsonl`)
  mkdirSync(join(where.home, ".claude", "projects", "-work-demo"), { recursive: true })
  mkdirSync(linked)
  copyFileSync(join(account, "launch.mjs"), join(linked, "launch.mjs"))
  symlinkSync(join(where.home, ".claude", "projects"), join(linked, "projects"))
  writeFileSync(shared, claudeRecord(SHARED_ID, "h1", "user", "Shared session"))
  writeFileSync(join(claudePool(where.home, env), "claude", "auto.mjs"), FAKE, { mode: 0o755 })

  const bin = join(root, "bin")
  const log = join(root, "log")
  mkdirSync(bin)
  mkdirSync(log)
  for (const tool of ["t3", "claude", "codex"]) writeFileSync(join(bin, tool), FAKE, { mode: 0o755 })
  Object.assign(env, {
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_LOG: log,
    FAKE_HOLD: join(root, "hold"),
    FAKE_TRANSCRIPTS: JSON.stringify({
      "thread-1": { path: claude, format: "claude", session: CLAUDE_ID, cwd: join(work, "demo") },
      [PLAIN_ID]: { path: plain, format: "claude", session: PLAIN_ID, cwd: join(work, "demo") },
      [SHARED_ID]: { path: shared, format: "claude", session: SHARED_ID, cwd: join(work, "demo") },
      [CODEX_ID]: { path: codex, format: "codex" },
    }),
  })
  const calls = () => readdirSync(log).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(log, name), "utf8")))
  return { ...base, work, account, linked, calls }
}

const procStart = pid => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
}

test("session.send hands a message to T3, Claude Code and Codex and follows its turn", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-send-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, work, account, linked, calls } = setup(root)
  const wide = []
  const logger = { info: event => wide.push(event), warn: event => wide.push(event) }
  const port = await freePort()
  const served = await startLink({ where, env, siteOrigin: SITE, logger, port, tailscale: false })
  t.after(() => served.close())

  const reader = (await pairDevice(env, "reader")).open()
  t.after(() => reader.close())
  const writerDevice = await pairDevice(env, "writer", "--send")
  const writer = writerDevice.open()
  t.after(() => writer.close())

  const sends = async () => Object.fromEntries((await writer.request("sessions.list", {})).sessions.map(session => [session.id, session.send]))
  assert.deepEqual(await sends(), {
    [`claude:${CLAUDE_ID}`]: { via: "t3" },
    [`claude:${PLAIN_ID}`]: { via: "claude" },
    [`claude:${SIGNED_OUT_ID}`]: null,
    [`claude:${SHARED_ID}`]: { via: "claude" },
    [`codex:${CODEX_ID}`]: { via: "codex" },
  })
  for (const [config, sessionId] of [[account, PLAIN_ID], [linked, SHARED_ID]]) {
    const registry = join(config, "sessions")
    mkdirSync(registry)
    writeFileSync(join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, procStart: procStart(process.pid) }))
    assert.deepEqual((await sends())[`claude:${sessionId}`], { via: "claude", caveat: "open-elsewhere" })
    writeFileSync(join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId, procStart: "1" }))
    assert.deepEqual((await sends())[`claude:${sessionId}`], { via: "claude" })
  }

  await assert.rejects(reader.request("session.send", { id: `claude:${PLAIN_ID}`, text: "hi" }), { code: "insufficient_scope" })
  for (const [text, reason] of [["", "text_empty"], [" \n\t", "text_empty"], ["a\0b", "text_nul"], ["x".repeat(32 * 1024 + 1), "text_too_long"], [42, "text_empty"]])
    await assert.rejects(writer.request("session.send", { id: `claude:${PLAIN_ID}`, text }), { code: `host:${reason}` })
  await assert.rejects(writer.request("session.send", { id: `claude:${SIGNED_OUT_ID}`, text: "hi" }), { code: "host:send_unsupported" })
  await assert.rejects(writer.request("session.send", { id: "claude:nope", text: "hi" }), { code: "host:session_unknown" })
  assert.equal(calls().length, 0)

  const cases = [
    { id: `claude:${CLAUDE_ID}`, via: "t3", tool: "t3", args: ["thread", "send", "--base-dir", join(where.home, ".t3"), "thread-1", "-"], result: { accepted: true, via: "t3", threadId: "thread-1" } },
    { id: `claude:${PLAIN_ID}`, via: "claude", tool: "claude", args: ["-p", "--resume", PLAIN_ID], cwd: join(work, "demo"), config: account, result: { accepted: true, via: "claude" } },
    { id: `claude:${SHARED_ID}`, via: "claude", tool: "auto.mjs", args: ["-p", "--resume", SHARED_ID], cwd: join(work, "demo"), result: { accepted: true, via: "claude" } },
    { id: `codex:${CODEX_ID}`, via: "codex", tool: "codex", args: ["exec", "resume", "--skip-git-repo-check", CODEX_ID, "-"], cwd: join(work, "other"), result: { accepted: true, via: "codex" } },
  ]
  for (const sent of cases) {
    const received = []
    const stop = writer.subscribe(`session:${sent.id}`, message => received.push(message))
    await until(() => received.find(message => message.kind === "snapshot"), `the ${sent.via} snapshot`)
    const trace = newTrace()
    assert.deepEqual(await writer.request("session.send", { id: sent.id, text: HOSTILE, ownerTools: true, allowedTools: ["mcp__everyplace__write"], permissionMode: "bypassPermissions" }, { trace }), sent.result)
    const events = await until(() => {
      const found = received.filter(message => message.kind === "event")
      return found.length >= 2 && found
    }, `the ${sent.via} turn`)
    assert.deepEqual(events.map(event => [event.data.message.role, event.data.message.text, event.trace?.traceId]), [
      ["user", HOSTILE, trace.traceId],
      ["assistant", "pong", trace.traceId],
    ])
    stop()

    const call = await until(() => calls().find(entry => entry.tool === sent.tool), `the ${sent.tool} call`)
    assert.deepEqual(call.args, sent.args)
    assert.equal(Buffer.from(call.stdin, "base64").toString("utf8"), HOSTILE)
    if (sent.cwd) assert.equal(call.cwd, sent.cwd)
    if (sent.config) assert.equal(call.config, sent.config)

    const { spans } = await writer.request("trace.get", { traceId: trace.traceId })
    const handler = spans.find(span => span.name === "handler.session.send")
    const hops = spans.filter(span => span.name.startsWith("send."))
    assert.deepEqual(hops.map(span => [span.name, span.code]), [
      ["send.adapter.choose", "ok"],
      [`send.adapter.${sent.via}`, "ok"],
      ["send.transcript.user", "ok"],
      ["send.transcript.reply", "ok"],
    ])
    for (const span of hops) assert.equal(span.parentId, handler.spanId)
    assert.ok(!JSON.stringify(spans).includes("pwned"))
  }
  assert.equal(existsSync(join(work, "demo", "pwned")), false)
  assert.equal(existsSync(join(work, "other", "pwned")), false)
  assert.ok(!JSON.stringify(wide).includes("pwned"))

  writeFileSync(env.FAKE_HOLD, "")
  const plain = { id: `claude:${PLAIN_ID}`, text: "first" }
  assert.deepEqual(await writer.request("session.send", plain), { accepted: true, via: "claude" })
  await assert.rejects(writer.request("session.send", { ...plain, text: "second" }), error => isHostError(error, "host:session_busy"))
  const both = await Promise.all([1, 2].map(n => writer.request("session.send", { id: `claude:${CLAUDE_ID}`, text: `queued ${n}` })))
  assert.deepEqual(both.map(result => result.via), ["t3", "t3"])
  unlinkSync(env.FAKE_HOLD)
  const exited = () => wide.filter(event => event.link?.event === "send_exited")
  await until(() => exited().length === 4, "the held turn to end")
  assert.deepEqual(exited().map(event => [event.link.via, event.link.code]), [["claude", 0], ["claude", 0], ["codex", 0], ["claude", 0]])
  assert.deepEqual(await writer.request("session.send", { ...plain, text: "third" }), { accepted: true, via: "claude" })
  await until(() => exited().length === 5, "the third turn to end")

  // Stop automatic reconnects before reusing the port and writer credential in the CLI.
  reader.close()
  writer.close()
  await served.close()
  writeFileSync(env.FAKE_HOLD, "")
  const child = spawn(process.execPath, [cli, "link", "serve", "--no-tailscale", "--port", String(port)], { env, stdio: ["ignore", "pipe", "inherit"] })
  t.after(() => child.exitCode === null && child.kill("SIGKILL"))
  let stdout = ""
  child.stdout.on("data", chunk => { stdout += chunk })
  await until(() => stdout.includes("Serving agent sessions at"), "serve to start", 15_000)
  const again = writerDevice.open()
  t.after(() => again.close())
  assert.equal((await again.request("sessions.list", {})).sessions.length, 5)
  const before = calls().length
  assert.deepEqual(await again.request("session.send", { id: `codex:${CODEX_ID}`, text: "held" }), { accepted: true, via: "codex" })
  const held = await until(() => calls().length > before && calls().find(entry => entry.tool === "codex" && Buffer.from(entry.stdin, "base64").toString() === "held"), "the held codex call")
  const exitedServe = once(child, "exit", { signal: AbortSignal.timeout(15_000) })
  child.kill("SIGTERM")
  const [code] = await exitedServe
  assert.equal(code, 0)
  assert.throws(() => process.kill(held.pid, 0), { code: "ESRCH" })
})

test("T3 gets a message while the session's transcript is still being read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-send-t3-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, calls } = setup(root)
  const sender = createSender({ env, home: where.home, pool: claudePool(where.home, env), t3Dir: join(where.home, ".t3"), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} } })
  const follows = []
  const sessions = {
    entry: id => ({ id, tool: "claude", t3: { threadId: "thread-1" } }),
    follow() {
      const read = Promise.withResolvers()
      follows.push({ read, stopped: 0 })
      return read.promise
    },
  }
  const following = follow => ({ settle() {}, stop: () => follow.stopped++ })
  const send = text => sender.send(sessions, { id: `claude:${CLAUDE_ID}`, text }, { signal: new AbortController().signal })

  assert.deepEqual(await send("first"), { accepted: true, via: "t3", threadId: "thread-1" })
  assert.equal(calls().filter(call => call.tool === "t3").length, 1)
  // The read ends after T3 answered, and the turn then follows the transcript until it ends.
  follows[0].read.resolve(following(follows[0]))
  await follows[0].read.promise
  assert.equal(follows[0].stopped, 0)

  // A session whose transcript can't be read still gets its message.
  const unread = send("second")
  await until(() => follows[1], "the second read")
  follows[1].read.reject(new Error("There is no session with that id."))
  assert.equal((await unread).accepted, true)

  await send("third")
  await sender.close()
  assert.equal(follows[0].stopped, 1)
  // A read that ends after its turn did stops following at once.
  follows[2].read.resolve(following(follows[2]))
  await follows[2].read.promise
  assert.equal(follows[2].stopped, 1)
})

const readProcSyscr = () => {
  try {
    const match = /^syscr:\s*(\d+)$/m.exec(readFileSync("/proc/self/io", "utf8"))
    return match ? Number(match[1]) : null
  } catch {
    return null
  }
}

test("describe.batch hoists pool and open-session scans across sessions without going stale", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-send-batch-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "home")
  const pool = join(root, "pool")
  const sharedProjects = join(home, ".claude", "projects")
  const projDir = join(sharedProjects, "proj-a")
  mkdirSync(projDir, { recursive: true })
  mkdirSync(join(home, ".claude", "sessions"), { recursive: true })
  for (let p = 0; p < 30; p++) {
    writeFileSync(join(home, ".claude", "sessions", `${100000 + p}.json`), JSON.stringify({ pid: process.pid, procStart: "1", sessionId: `idle-${p}` }))
  }
  mkdirSync(join(pool, "claude"), { recursive: true })
  writeFileSync(join(pool, "claude", "auto.mjs"), "#!/bin/sh\n")
  for (let a = 1; a <= 3; a++) {
    const acc = join(pool, "claude", `acct-${a}`)
    mkdirSync(join(acc, "sessions"), { recursive: true })
    writeFileSync(join(acc, "launch.mjs"), "#!/bin/sh\n")
    symlinkSync(sharedProjects, join(acc, "projects"))
    for (let p = 0; p < 20; p++) {
      writeFileSync(join(acc, "sessions", `${200000 + a * 100 + p}.json`), JSON.stringify({ pid: process.pid, procStart: "1", sessionId: `acct-${a}-${p}` }))
    }
  }
  const liveFile = join(pool, "claude", "acct-2", "sessions", `${process.pid}.json`)
  writeFileSync(liveFile, JSON.stringify({ pid: process.pid, procStart: procStart(process.pid), sessionId: "sess-3" }))

  const sender = createSender({ env: {}, home, pool, t3Dir: join(root, "t3"), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} } })
  const list = Array.from({ length: 30 }, (_, i) => ({
    id: `claude:sess-${i}`,
    tool: "claude",
    folder: projDir,
    path: join(projDir, `sess-${i}.jsonl`),
  }))

  // Exact parity with single describe() calls.
  const batched = sender.describe.batch()
  assert.deepEqual(list.map(batched), list.map(sender.describe))
  assert.deepEqual(batched(list[3]), { via: "claude", caveat: "open-elsewhere" })
  assert.deepEqual(batched(list[0]), { via: "claude" })

  // Work count: 30 sessions in one batch reads pid files once per config, not 30x.
  const s0 = readProcSyscr()
  const single = sender.describe.batch()
  single(list[0])
  const s1 = readProcSyscr()
  const many = sender.describe.batch()
  for (const session of list) many(session)
  const s2 = readProcSyscr()
  if (s0 !== null && s1 !== null && s2 !== null) {
    const oneCost = Math.max(1, s1 - s0)
    const thirtyCost = s2 - s1
    assert.ok(thirtyCost <= oneCost * 2 + 20, `expected batched describe to reuse snapshot (1 session=${oneCost} syscr, 30 sessions=${thirtyCost} syscr)`)
  }

  // Freshness: a new batch sees pid-file removal immediately.
  unlinkSync(liveFile)
  assert.deepEqual(sender.describe.batch()(list[3]), { via: "claude" })
})

test("a send canceled before its command starts delivers nothing and frees the session", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-send-cancel-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { env, where, work, claude, codex, calls } = setup(root)
  const plain = join(claude, "..", `${PLAIN_ID}.jsonl`)
  const sender = createSender({ env, home: where.home, pool: claudePool(where.home, env), t3Dir: join(where.home, ".t3"), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} } })
  t.after(() => sender.close())
  const cases = [
    { id: `claude:${CLAUDE_ID}`, tool: "claude", t3: { threadId: "thread-1" }, result: { accepted: true, via: "t3", threadId: "thread-1" } },
    { id: `claude:${PLAIN_ID}`, tool: "claude", folder: join(work, "demo"), path: plain, result: { accepted: true, via: "claude" } },
    { id: `codex:${CODEX_ID}`, tool: "codex", folder: join(work, "other"), path: codex, result: { accepted: true, via: "codex" } },
  ]
  for (const { result, ...session } of cases) {
    const before = calls().length
    for (const step of ["entry", "follow", "timeout"]) {
      const request = new AbortController()
      let started = 0
      let stopped = 0
      const sessions = {
        async entry() {
          if (step === "entry") request.abort()
          return session
        },
        // T3 does not wait for the transcript, so the abort comes before the first await.
        follow(_id, turn) {
          started++
          if (step === "timeout") turn.finish("timeout")
          request.abort()
          return Promise.resolve({ settle() {}, stop: () => stopped++ })
        },
      }
      await assert.rejects(sender.send(sessions, { id: session.id, text: HOSTILE }, { signal: request.signal }), { code: "connection_closed", message: "The request was canceled before the message was sent." })
      assert.equal(sender.turn(session.id), undefined)
      assert.deepEqual([started, stopped], step === "entry" ? [0, 0] : [1, 1])
    }

    const sessions = { entry: async () => session, follow: async () => ({ settle() {}, stop() {} }) }
    assert.deepEqual(await sender.send(sessions, { id: session.id, text: HOSTILE }, { signal: new AbortController().signal }), result)
    await sender.turn(session.id)?.ended
    assert.equal(calls().length, before + 1, `${result.via} runs only for the send nobody canceled`)
  }
  assert.deepEqual(calls().map(call => Buffer.from(call.stdin, "base64").toString("utf8")), cases.map(() => HOSTILE))
})

test("a session record that holds no object does not hide the sessions open elsewhere", (t) => {
  const root = mkdtempSync(join(tmpdir(), "everyplace-link-send-null-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, ".claude")
  const registry = join(config, "sessions")
  mkdirSync(registry, { recursive: true })
  for (const [pid, text] of [[1, "null"], [2, "42"], [3, "[]"], [4, "\"text\""]]) writeFileSync(join(registry, `${pid}.json`), text)
  writeFileSync(join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: "open", procStart: procStart(process.pid) }))
  const sender = createSender({ env: {}, home: root, pool: join(root, "pool"), t3Dir: join(root, "t3"), recorder: createSpanRecorder({ sink() {} }), logger: { info() {}, warn() {} } })
  const describe = id => sender.describe({ id: `claude:${id}`, tool: "claude", folder: root, path: join(config, "projects", "demo", `${id}.jsonl`) })
  assert.deepEqual(describe("open"), { via: "claude", caveat: "open-elsewhere" })
  assert.deepEqual(describe("idle"), { via: "claude" })
})
