import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs"
import fsp from "node:fs/promises"
import { createServer } from "node:http"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { type TestContext } from "node:test"
import { hash, replaceFile, runPoolClaude, terminalEvent } from "../src/claude-launch.mjs"
import { claudeCommand, claudeProfiles, ensureClaudeLauncher, hasClaudeRegistration } from "../src/claude.ts"
import { claudeCooldowns, pollCooldowns, claudeIdle, closeClaudeRotation, reconcileClaudeCooldowns, recoverClaude, selectClaude, selectClaudeAsync } from "../src/claude-rotation.ts"
import { Router } from "../src/routing.ts"
import { recordUsage } from "../src/usage.ts"

function claudeFixture(t: TestContext, names = ["alpha", "beta"]) {
  const dir = mkdtempSync(join(tmpdir(), "claude-rot-"))
  const root = join(dir, "claude")
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const name of names) {
    const home = join(root, name)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    writeFileSync(join(home, "launch.mjs"), "", { mode: 0o700 })
  }
  t.after(() => {
    closeClaudeRotation(dir)
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, root }
}

test("cached claudeProfiles detects immediate writes, replacements, profile changes, and expiry", async t => {
  const { dir, root } = claudeFixture(t, ["alpha"])
  const home = join(root, "alpha")
  const quotaFile = join(home, "everyplace-quota.json")
  const renews = Date.now() + 3600_000
  const checked = Date.now() - 1000

  writeFileSync(quotaFile, JSON.stringify({ checked, week: { left: 90, renews } }), { mode: 0o600 })
  assert.equal(claudeProfiles(dir)[0].week?.left, 90)

  // Immediate same-length in-place overwrite inside the same filesystem clock tick.
  writeFileSync(quotaFile, JSON.stringify({ checked, week: { left: 80, renews } }), { mode: 0o600 })
  assert.equal(claudeProfiles(dir)[0].week?.left, 80)

  // Wait past racy window to exercise steady-state cache hit, then verify atomic replaceFile and removal invalidate it.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(claudeProfiles(dir)[0].week?.left, 80)
  assert.equal(claudeProfiles(dir)[0].week?.left, 80)

  replaceFile(quotaFile, JSON.stringify({
    checked,
    sessionChecked: checked - 10,
    weekChecked: checked - 20,
    plan: "max5",
    week: { left: 25, renews },
    models: { opus: { left: 40, renews } },
    modelChecked: { opus: checked - 30 },
  }), 0o600)
  const replaced = claudeProfiles(dir)[0]
  assert.equal(replaced.week?.left, 25)
  assert.equal(replaced.plan, "max5")
  assert.equal(replaced.sessionChecked, checked - 10)
  assert.equal(replaced.weekChecked, checked - 20)
  assert.deepEqual(replaced.modelChecked, { opus: checked - 30 })

  // Adding and removing profiles updates cached directory listing immediately.
  const beta = join(root, "beta")
  mkdirSync(beta, { mode: 0o700 })
  writeFileSync(join(beta, "launch.mjs"), "", { mode: 0o700 })
  assert.deepEqual(claudeProfiles(dir).map(p => p.name), ["alpha", "beta"])

  rmSync(join(beta, "launch.mjs"))
  assert.deepEqual(claudeProfiles(dir).map(p => p.name), ["alpha"])

  // Expired window is filtered out in memory even without rewriting the file.
  const soon = Date.now() + 200
  replaceFile(quotaFile, JSON.stringify({ checked: Date.now() - 100, session: { left: 50, renews: soon } }), 0o600)
  assert.equal(claudeProfiles(dir)[0].session?.left, 50)
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(claudeProfiles(dir)[0].session, undefined)
})

test("ensureClaudeLauncher stat-caches unchanged auto.mjs and repairs same-size edits, mode changes, symlinks, and deletions", async t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-launcher-cache-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const autoPath = join(dir, "claude", "auto.mjs")
  const source = readFileSync(new URL("../src/claude-launch.mjs", import.meta.url))

  // Initial call creates auto.mjs with mode 0o700 and exact source contents.
  ensureClaudeLauncher(dir)
  const initialStat = lstatSync(autoPath)
  assert.equal(initialStat.isFile(), true)
  assert.equal(initialStat.mode & 0o777, 0o700)
  assert.equal(readFileSync(autoPath).equals(source), true)

  // Immediate same-size in-place overwrite inside the same filesystem clock tick must be detected and repaired.
  const corrupted = Buffer.from(source)
  corrupted[0] = corrupted[0] === 0x23 ? 0x2f : 0x23
  writeFileSync(autoPath, corrupted)
  assert.equal(readFileSync(autoPath).equals(source), false)
  ensureClaudeLauncher(dir)
  assert.equal(readFileSync(autoPath).equals(source), true)

  // Wait past the racy-mtime window, warm the cache, and confirm repeat calls do not rewrite auto.mjs.
  await new Promise(resolve => setTimeout(resolve, 30))
  ensureClaudeLauncher(dir)
  const warmStat = lstatSync(autoPath)
  ensureClaudeLauncher(dir)
  ensureClaudeLauncher(dir)
  const afterRepeat = lstatSync(autoPath)
  assert.equal(afterRepeat.ino, warmStat.ino)
  assert.equal(afterRepeat.mtimeMs, warmStat.mtimeMs)

  for (const parent of [join(dir, "claude"), dir]) {
    chmodSync(parent, 0o777)
    assert.throws(() => ensureClaudeLauncher(dir), /private, owner-only pool directory/)
    chmodSync(parent, 0o700)
  }

  // Same-size overwrite after cache warmup advances mtime/ctime and is repaired.
  writeFileSync(autoPath, corrupted)
  ensureClaudeLauncher(dir)
  assert.equal(readFileSync(autoPath).equals(source), true)

  // Mode change invalidates cache and restores 0o700.
  await new Promise(resolve => setTimeout(resolve, 30))
  ensureClaudeLauncher(dir)
  chmodSync(autoPath, 0o644)
  ensureClaudeLauncher(dir)
  assert.equal(lstatSync(autoPath).mode & 0o777, 0o700)
  assert.equal(readFileSync(autoPath).equals(source), true)

  // Replacing auto.mjs with a symlink is repaired back to a regular 0o700 file.
  const decoy = join(dir, "decoy.mjs")
  writeFileSync(decoy, source, { mode: 0o700 })
  rmSync(autoPath)
  symlinkSync(decoy, autoPath)
  ensureClaudeLauncher(dir)
  assert.equal(lstatSync(autoPath).isFile(), true)
  assert.equal(lstatSync(autoPath).mode & 0o777, 0o700)

  // Deleting auto.mjs recreates it cleanly.
  rmSync(autoPath)
  ensureClaudeLauncher(dir)
  assert.equal(lstatSync(autoPath).isFile(), true)
  assert.equal(readFileSync(autoPath).equals(source), true)
})

test("rotation store uses WAL mode, preserves multi-call state, and closes cleanly", async t => {
  const { dir } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()

  assert.equal(claudeIdle(dir, "0".repeat(64), 0), true)
  const first = selectClaude(dir, router, { model: "sonnet" })
  assert.ok(first.name && first.registration)
  const second = await selectClaudeAsync(dir, router, { model: "sonnet" })
  assert.ok(second.name && second.registration)
  assert.notEqual(first.name, second.name)
  assert.equal(claudeIdle(dir, first.registration, Date.now() - 60_000), false)

  const session = hash("session", randomUUID())
  const cwd = hash("cwd:all", "/tmp/project")
  const interactive = hash("cwd:interactive", "/tmp/project")
  selectClaude(dir, router, {
    event: "started",
    registration: first.registration,
    key: session,
    directory: cwd,
    interactiveDirectory: interactive,
  })
  assert.equal((await selectClaudeAsync(dir, router, { key: cwd, resume: true })).name, first.name)
  assert.equal((await selectClaudeAsync(dir, router, { key: interactive, resume: true })).name, first.name)

  const dbPath = join(dir, "claude-rotation.db")
  assert.equal(statSync(dbPath).mode & 0o777, 0o600)
  const reader = new DatabaseSync(dbPath, { readOnly: true })
  t.after(() => reader.close())
  assert.equal((reader.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal")

  // Cooldown update is visible immediately to external readers and blocks re-selection.
  const reset = Math.floor(Date.now() / 1000) + 3600
  selectClaude(dir, router, { event: "limited", registration: first.registration, reset })
  assert.equal(reader.prepare("SELECT cooldown FROM cooldowns WHERE profile = ?").get(first.registration)?.cooldown, reset * 1000)
  assert.equal(selectClaude(dir, router, { key: session, resume: true }).error, "session_limited")

  closeClaudeRotation(dir)
  // Re-opening after close continues seamlessly from persisted WAL state.
  assert.equal((await selectClaudeAsync(dir, router, { model: "sonnet" })).name, second.name)
})

test("transcript lookup enforces uniqueness and tamper checks with cache invalidation", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()
  const alphaHome = join(root, "alpha")
  const alphaReg = claudeProfiles(dir).find(p => p.name === "alpha")!.registration

  const id = randomUUID()
  const key = hash("session", id)
  selectClaude(dir, router, { event: "started", registration: alphaReg, key, directory: hash("cwd:all", "/tmp") })
  selectClaude(dir, router, { event: "limited", registration: alphaReg })

  const projA = join(alphaHome, "projects", "a")
  const projB = join(alphaHome, "projects", "b")
  mkdirSync(projA, { recursive: true, mode: 0o700 })
  mkdirSync(projB, { recursive: true, mode: 0o700 })
  const fileA = join(projA, `${id}.jsonl`)
  const fileB = join(projB, `${id}.jsonl`)

  const probe = () => selectClaudeAsync(dir, router, { key, resume: true, handoff: true, probe: true })

  // Missing transcript fails closed.
  assert.equal((await probe()).error, "session_limited")

  // Symlink is rejected.
  const decoy = join(alphaHome, "decoy")
  writeFileSync(decoy, "secret", { mode: 0o600 })
  symlinkSync(decoy, fileA)
  assert.equal((await probe()).error, "session_limited")
  rmSync(fileA)

  // Empty file is rejected.
  writeFileSync(fileA, "", { mode: 0o600 })
  assert.equal((await probe()).error, "session_limited")

  // Hardlink (nlink > 1) is rejected even after cache warms.
  writeFileSync(fileA, "history\n", { mode: 0o600 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await probe()).transcript, fileA)
  const hardlink = join(alphaHome, "hardlink")
  linkSync(fileA, hardlink)
  assert.equal((await probe()).error, "session_limited")
  rmSync(hardlink)
  assert.equal((await probe()).transcript, fileA)

  // Duplicate in a second project folder invalidates cache and rejects handoff.
  writeFileSync(fileB, "duplicate\n", { mode: 0o600 })
  assert.equal((await probe()).error, "session_limited")

  // Removing the duplicate makes the unique transcript valid again immediately.
  rmSync(fileB)
  const handedOff = await selectClaudeAsync(dir, router, { key, resume: true, handoff: true })
  assert.equal(handedOff.name, "beta")
  assert.equal(handedOff.transcript, fileA)

  // Neither the raw session UUID nor the transcript path is persisted to SQLite.
  closeClaudeRotation(dir)
  const dbBytes = readFileSync(join(dir, "claude-rotation.db")).toString("latin1")
  assert.equal(dbBytes.includes(id), false)
  assert.equal(dbBytes.includes(fileA), false)
})

test("recordUsage batches request and signal deltas into WAL SQLite and flushes on interval and close", async t => {
  const dir = mkdtempSync(join(tmpdir(), "usage-batch-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const usage = recordUsage(dir, true, 40)
  t.after(() => usage.close())

  for (let i = 0; i < 5; i++) {
    usage.request({ endpoint: "/v1/messages", route: "native", client: "unknown", failed: i % 2 === 0, bytes: 100, durationMs: 10 })
    usage.signals!(new Set(["request", "idea"]))
  }

  const file = join(dir, "teleproxy.db")
  const reader = new DatabaseSync(file, { readOnly: true })
  t.after(() => reader.close())
  assert.equal((reader.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal")

  // Buffered in memory before flush.
  assert.equal(reader.prepare("SELECT count(*) AS rows FROM requests").get()?.rows, 0)

  // Explicit flush commits both requests and prompt_signals atomically.
  usage.flush()
  const reqRow = reader.prepare("SELECT requests, errors, bytes, durationMs FROM requests WHERE endpoint = ?").get("/v1/messages")
  assert.deepEqual({ ...reqRow }, { requests: 5, errors: 3, bytes: 500, durationMs: 50 })
  const sigRows = reader.prepare("SELECT signal, hits FROM prompt_signals ORDER BY signal").all().map(r => [r.signal, r.hits])
  assert.deepEqual(sigRows, [["idea", 5], ["request", 5]])

  // Periodic timer flushes automatically.
  usage.request({ endpoint: "/v1/messages", route: "native", client: "unknown", failed: false, bytes: 20, durationMs: 5 })
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(reader.prepare("SELECT requests FROM requests WHERE endpoint = ?").get("/v1/messages")?.requests, 6)

  // Close flushes remaining deltas and is idempotent.
  usage.request({ endpoint: "/v1/responses", route: "native", client: "unknown", failed: true, bytes: 30, durationMs: 7 })
  usage.signals!(new Set(["request"]))
  usage.close()
  usage.close()
  assert.equal(reader.prepare("SELECT requests FROM requests WHERE endpoint = ?").get("/v1/responses")?.requests, 1)
  assert.equal(reader.prepare("SELECT hits FROM prompt_signals WHERE signal = ?").get("request")?.hits, 6)
})

test("terminalEvent skips writes on missing or already-empty PreToolUse marker and preserves agent_id guard", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pretool-"))
  const prev = process.env.EVERYPLACE_CLAUDE_TERMINAL
  const marker = randomUUID()
  const markerPath = join(dir, ".rotation-" + marker)
  process.env.EVERYPLACE_CLAUDE_TERMINAL = marker
  t.after(() => {
    if (prev === undefined) delete process.env.EVERYPLACE_CLAUDE_TERMINAL
    else process.env.EVERYPLACE_CLAUDE_TERMINAL = prev
    rmSync(dir, { recursive: true, force: true })
  })

  const watchEvents: string[] = []
  const watcher = watch(dir, (_, file) => {
    if (file) watchEvents.push(String(file))
  })
  t.after(() => watcher.close())

  // Missing marker file: PreToolUse is a no-op (no file created, no watcher wakeup).
  terminalEvent(dir, { hook_event_name: "PreToolUse" })
  assert.equal(existsSync(markerPath), false)

  // UserPromptSubmit writes the prompt hash.
  terminalEvent(dir, { hook_event_name: "UserPromptSubmit", prompt_id: "turn-1" })
  assert.equal(readFileSync(markerPath, "utf8"), hash("prompt", "turn-1"))

  // Subagent PreToolUse (agent_id present) must NOT clear the marker.
  terminalEvent(dir, { hook_event_name: "PreToolUse", agent_id: "subagent-1" })
  assert.equal(readFileSync(markerPath, "utf8"), hash("prompt", "turn-1"))

  // Main-agent PreToolUse clears a non-empty marker.
  terminalEvent(dir, { hook_event_name: "PreToolUse" })
  assert.equal(readFileSync(markerPath, "utf8"), "")
  const emptyIno = lstatSync(markerPath).ino

  // Drain any pending watcher callbacks from the non-empty clear.
  await new Promise(resolve => setTimeout(resolve, 30))
  watchEvents.length = 0

  // Subsequent PreToolUse calls on an already-empty marker do not rewrite or wake fs.watch.
  for (let i = 0; i < 10; i++) terminalEvent(dir, { hook_event_name: "PreToolUse" })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(lstatSync(markerPath).ino, emptyIno)
  assert.deepEqual(watchEvents, [])

  // replaceFile cleans up its temp file on failure (e.g. target is a directory).
  const dirTarget = join(dir, "subdir")
  mkdirSync(dirTarget)
  assert.throws(() => replaceFile(dirTarget, "content", 0o600))
  assert.equal(existsSync(dirTarget), true)
  const leftover = readdirSync(dir).filter(f => f.startsWith("subdir."))
  assert.deepEqual(leftover, [])
})

test("supportsHandoff is memoized per PATH and runs in parallel with probe during cross-profile handoff", async t => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-memo-"))
  const bin = join(dir, "bin")
  const home = join(dir, "claude", "beta")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  writeFileSync(join(home, "settings.json"), "{}\n", { mode: 0o600 })
  const versionCalls = join(dir, "version-calls")
  writeFileSync(join(bin, "claude"), `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo 1 >> "${versionCalls}"
  echo "2.1.302 (Claude Code)"
  exit 0
fi
exit 0
`, { mode: 0o700 })

  const server = createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const payload = JSON.parse(body)
      if (!payload.handoff) {
        res.end(JSON.stringify({ error: "session_limited" }))
      } else if (payload.probe) {
        res.end(JSON.stringify({ registration: "b".repeat(64), transcript: join(dir, "session.jsonl") }))
      } else {
        res.end(JSON.stringify({ name: "beta", registration: "b".repeat(64), transcript: join(dir, "session.jsonl") }))
      }
    })
  })
  server.listen(join(dir, "control.sock"))
  await once(server, "listening")
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const env = { HOME: dir, PATH: `${bin}:${process.env.PATH ?? ""}` }
  const id = randomUUID()
  assert.equal(await runPoolClaude(dir, ["-p", "--resume", id], env), 0)
  assert.equal(await runPoolClaude(dir, ["-p", "--resume", id], env), 0)
  // claude --version was spawned only once across two handoffs with the same PATH.
  assert.equal(readFileSync(versionCalls, "utf8").trim().split("\n").length, 1)
})

test("selectClaudeAsync revalidates handoff target after awaiting transcript lookup", async t => {
  // The only fallback can become unavailable in SQLite or on disk during lookup.
  for (const change of ["cooldown", "removal"]) {
    const { dir, root } = claudeFixture(t, ["alpha", "beta"])
    const router = new Router()
    const profiles = claudeProfiles(dir)
    const alpha = profiles.find(p => p.name === "alpha")!
    const beta = profiles.find(p => p.name === "beta")!

    const id = randomUUID()
    const key = hash("session", id)
    const folder = join(root, "alpha", "projects", "p")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    writeFileSync(join(folder, `${id}.jsonl`), "history\n", { mode: 0o600 })

    selectClaude(dir, router, { event: "started", registration: alpha.registration, key, directory: hash("cwd:all", "/tmp") })
    selectClaude(dir, router, { event: "limited", registration: alpha.registration })

    const pending = selectClaudeAsync(dir, router, { key, resume: true, handoff: true })
    if (change === "removal") rmSync(join(root, "beta", "launch.mjs"))
    else selectClaude(dir, router, { event: "limited", registration: beta.registration })
    const result = await pending
    assert.equal(result.error, "session_limited")

    const reader = new DatabaseSync(join(dir, "claude-rotation.db"), { readOnly: true })
    t.after(() => reader.close())
    assert.equal(reader.prepare("SELECT profile FROM handoffs WHERE session = ?").get(key), undefined)
  }

  // Case 2: preferred fallback (beta) becomes limited mid-await, so commit re-picks gamma.
  {
    const { dir, root } = claudeFixture(t, ["alpha", "beta", "gamma"])
    const now = Date.now()
    writeFileSync(join(root, "beta", "everyplace-quota.json"), JSON.stringify({ checked: now - 1000, week: { left: 50, renews: now + 3600_000 } }), { mode: 0o600 })
    writeFileSync(join(root, "gamma", "everyplace-quota.json"), JSON.stringify({ checked: now - 1000, week: { left: 50, renews: now + 7200_000 } }), { mode: 0o600 })

    const router = new Router()
    const profiles = claudeProfiles(dir)
    const alpha = profiles.find(p => p.name === "alpha")!
    const beta = profiles.find(p => p.name === "beta")!
    const gamma = profiles.find(p => p.name === "gamma")!

    const id = randomUUID()
    const key = hash("session", id)
    const folder = join(root, "alpha", "projects", "p")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const transcript = join(folder, `${id}.jsonl`)
    writeFileSync(transcript, "history\n", { mode: 0o600 })

    selectClaude(dir, router, { event: "started", registration: alpha.registration, key, directory: hash("cwd:all", "/tmp") })
    selectClaude(dir, router, { event: "limited", registration: alpha.registration })

    const pending = selectClaudeAsync(dir, router, { key, resume: true, handoff: true })
    selectClaude(dir, router, { event: "limited", registration: beta.registration })
    const result = await pending
    assert.equal(result.name, "gamma")
    assert.equal(result.registration, gamma.registration)
    assert.equal(result.transcript, transcript)
  }
})

test("new sessions drain the account that expires first, but not past the reserve", t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const now = Date.now()
  const quota = (name: string, left: number, days: number, checked: number) =>
    replaceFile(join(root, name, "everyplace-quota.json"), JSON.stringify({ checked, week: { left, renews: now + days * 86_400_000 } }), 0o600)
  quota("alpha", 4, 1, now - 1000)
  quota("beta", 80, 5, now - 1000)
  const router = new Router()
  const pick = (input = {}) => selectClaude(dir, router, { model: "sonnet", ...input }).name
  assert.equal(pick({ probe: true }), "alpha")
  assert.equal(pick({ probe: true }), "alpha")
  assert.deepEqual(Array.from({ length: 5 }, () => pick()), ["alpha", "alpha", "beta", "beta", "beta"])
  const reading = () => {
    for (const end = Date.now() + 2; Date.now() < end;);
    return Date.now()
  }
  quota("alpha", 4, 1, reading())
  assert.equal(pick(), "alpha")
  quota("alpha", 1, 1, reading())
  assert.equal(pick(), "beta")
  assert.equal(pick({ caller: { kind: "automated", source: "babysitter" } }), "alpha")
  for (const caller of [{ kind: "robot" }, { kind: "automated", source: "Not Valid" }, null]) {
    assert.throws(() => selectClaude(dir, router, { model: "sonnet", caller } as never), /Invalid caller/)
  }
})

test("an automated agent that names itself drains an account the reserve keeps from interactive sessions", t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const now = Date.now()
  const quota = (name: string, left: number, days: number) =>
    replaceFile(join(root, name, "everyplace-quota.json"), JSON.stringify({ checked: now - 1000, week: { left, renews: now + days * 86_400_000 } }), 0o600)
  quota("alpha", 1, 1)
  quota("beta", 80, 5)
  const pick = (input = {}) => selectClaude(dir, new Router(), { model: "sonnet", ...input }).name
  assert.equal(pick(), "beta")
  assert.equal(pick({ actor: "kind=service; origin=babysitter" }), "alpha")
  assert.equal(pick({ actor: "kind=service; harness=claude-code; origin=task", hints: { ci: false, terminal: false, stream: false } }), "alpha")
  assert.equal(pick({ hints: { ci: true, terminal: false, stream: false } }), "alpha")
  // `claude -p` alone is not enough: only an actor or CI says nobody is watching.
  assert.equal(pick({ hints: { ci: false, terminal: false, stream: false } }), "beta")
  assert.equal(pick({ actor: "kind=person; origin=babysitter", hints: { ci: false, terminal: true, stream: false } }), "beta")
  // An actor that is not valid is ignored, and the session stays interactive.
  for (const actor of ["", "garbage", "kind=service; origin=../etc/passwd", "kind=service; origin=" + "x".repeat(100), "kind=robot"]) {
    assert.equal(pick({ actor }), "beta", actor)
  }
  for (const input of [{ actor: 5 }, { actor: "x".repeat(257) }, { hints: { ci: "yes" } }, { hints: null }, { hints: { stream: 1 } }]) {
    assert.throws(() => selectClaude(dir, new Router(), { model: "sonnet", ...input } as never), /Invalid (actor|hints)/)
  }
})

test("an interactive resume leaves an account at the reserve, and nothing else is moved", t => {
  function setup(betaLeft = 80) {
    const { dir, root } = claudeFixture(t, ["alpha", "beta"])
    const now = Date.now()
    const quota = (name: string, left: number, days: number) =>
      replaceFile(join(root, name, "everyplace-quota.json"), JSON.stringify({ checked: now - 1000, week: { left, renews: now + days * 86_400_000 } }), 0o600)
    quota("alpha", 1, 1)
    quota("beta", betaLeft, 5)
    const id = randomUUID()
    const key = hash("session", id)
    const folder = join(root, "alpha", "projects", "p")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const transcript = join(folder, `${id}.jsonl`)
    writeFileSync(transcript, "history\n", { mode: 0o600 })
    const router = new Router()
    const alpha = claudeProfiles(dir).find(p => p.name === "alpha")!
    selectClaude(dir, router, { event: "started", registration: alpha.registration, key, directory: hash("cwd:all", "/tmp") })
    const resume = (input = {}) => selectClaude(dir, router, { key, model: "sonnet", resume: true, canHandoff: true, ...input })
    const handoff = () => {
      const reader = new DatabaseSync(join(dir, "claude-rotation.db"), { readOnly: true })
      try { return (reader.prepare("SELECT profile FROM handoffs WHERE session = ?").get(key) as { profile: string } | undefined)?.profile } finally { reader.close() }
    }
    return { resume, handoff, transcript, alpha: alpha.registration, beta: claudeProfiles(dir).find(p => p.name === "beta")!.registration }
  }
  const automated = { actor: "kind=service; origin=babysitter" }
  const staying = setup()
  assert.equal(staying.resume(automated).name, "alpha")
  assert.equal(staying.resume({ hints: { ci: false, terminal: false, stream: true } }).name, "alpha")
  assert.equal(staying.resume({ probe: true }).registration, staying.alpha)
  assert.equal(staying.resume({ canHandoff: false }).name, "alpha")
  assert.equal(staying.handoff(), undefined)
  const moved = setup()
  const hints = { ci: false, terminal: true, stream: false }
  assert.equal(moved.resume({ hints }).error, "session_limited")
  assert.equal(moved.resume({ hints, handoff: true, canHandoff: false, probe: true }).registration, moved.beta)
  assert.equal(moved.handoff(), undefined)
  const result = moved.resume({ hints, handoff: true, canHandoff: false })
  assert.deepEqual([result.name, result.registration, result.transcript], ["beta", moved.beta, moved.transcript])
  assert.equal(moved.handoff(), moved.beta)
  // With no account above the reserve, the session stays where it is.
  assert.equal(setup(2).resume().name, "alpha")
})

test("failed rotation store initialization does not schedule a dangling idle timer", t => {
  const { dir } = claudeFixture(t, ["alpha"])
  const dbPath = join(dir, "claude-rotation.db")
  const seed = new DatabaseSync(dbPath)
  seed.exec("CREATE TABLE selections (wrong_col TEXT)")
  seed.close()

  const scheduled = t.mock.method(globalThis, "setTimeout")
  assert.throws(() => selectClaude(dir, new Router(), { model: "sonnet" }))
  assert.equal(scheduled.mock.callCount(), 0)
})

test("a limited session is recoverable only while another profile can take its transcript", async t => {
  const { dir, root } = claudeFixture(t)
  const router = new Router()
  const sessionId = randomUUID()
  const [alpha, beta] = claudeProfiles(dir).map(p => p.registration)
  const reset = Math.floor(Date.now() / 1000) + 3600
  const ready = () => recoverClaude({ sessionId, model: "claude-fable-5-2" }, input => selectClaudeAsync(dir, router, input))
  assert.equal(await ready(), false)
  selectClaude(dir, router, { event: "started", registration: alpha, key: hash("session", sessionId), directory: hash("cwd:all", "/tmp/project") })
  const project = join(root, "alpha", "projects", "project")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, sessionId + ".jsonl"), "{}\n")
  assert.equal(await ready(), false)
  selectClaude(dir, router, { event: "limited", registration: alpha, reset })
  assert.equal(await ready(), true)
  selectClaude(dir, router, { event: "limited", registration: beta, reset })
  assert.equal(await ready(), false)
})

test("a session that already moved is recoverable only once its current profile is limited", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta", "gamma"])
  const router = new Router()
  const sessionId = randomUUID()
  const key = hash("session", sessionId)
  const profiles = claudeProfiles(dir).map(p => p.registration)
  const reset = Math.floor(Date.now() / 1000) + 3600
  const ready = () => recoverClaude({ sessionId, model: "claude-fable-5-2" }, input => selectClaudeAsync(dir, router, input))
  selectClaude(dir, router, { event: "started", registration: profiles[0], key, directory: hash("cwd:all", "/tmp/project") })
  const project = join(root, "alpha", "projects", "project")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, sessionId + ".jsonl"), "{}\n")
  selectClaude(dir, router, { event: "limited", registration: profiles[0], reset })
  const moved = await selectClaudeAsync(dir, router, { key, resume: true, handoff: true })
  assert.notEqual(moved.registration, profiles[0])
  assert.equal(await ready(), false)
  selectClaude(dir, router, { event: "limited", registration: moved.registration, reset })
  assert.equal(await ready(), true)
})

test("accounts share one transcripts folder, where a session forked by another program can resume", async t => {
  const { dir, root } = claudeFixture(t)
  const router = new Router()
  const env = { HOME: join(dir, "user") }
  const store = join(env.HOME, ".claude", "projects")
  const alpha = join(root, "alpha", "projects")
  const [moved, copied, forked] = [randomUUID(), randomUUID(), randomUUID()].map(id => id + ".jsonl")
  for (const folder of [join(alpha, "p", "memory"), join(alpha, "q"), join(store, "p", "memory")]) mkdirSync(folder, { recursive: true })
  writeFileSync(join(alpha, "q", moved), "history\n")
  writeFileSync(join(alpha, "p", copied), "one\ntwo\n")
  writeFileSync(join(store, "p", copied), "one\n")
  writeFileSync(join(alpha, "p", "memory", "MEMORY.md"), "alpha notes")
  writeFileSync(join(store, "p", "memory", "MEMORY.md"), "other notes")
  t.mock.method(console, "log", () => {})
  const kept = t.mock.method(console, "error", () => {})
  const install = () => claudeCommand(["claude", "--launcher"], dir, env)

  assert.equal(install(), 0)
  for (const name of ["alpha", "beta"]) assert.ok(lstatSync(join(root, name, "projects")).isSymbolicLink())
  assert.equal(readFileSync(join(store, "q", moved), "utf8"), "history\n")
  assert.equal(readFileSync(join(root, "beta", "projects", "p", copied), "utf8"), "one\ntwo\n")
  assert.equal(statSync(join(store, "p", copied)).nlink, 1)

  // A file that differs from the shared one stays beside the link, and nothing else does.
  assert.equal(readFileSync(join(store, "p", "memory", "MEMORY.md"), "utf8"), "other notes")
  const [aside, ...others] = readdirSync(join(root, "alpha")).filter(name => name.startsWith("projects."))
  assert.deepEqual(others, [])
  assert.deepEqual(readdirSync(join(root, "alpha", aside), { recursive: true }).sort(), ["p", "p/memory", "p/memory/MEMORY.md"])
  assert.match(kept.mock.calls[0].arguments[0], /^Kept .+\/alpha\/projects\.[a-f0-9-]{36}: its files differ/)
  assert.equal(install(), 0)
  assert.equal(kept.mock.callCount(), 1)

  // A session that ran out of quota still moves through the link.
  const registration = claudeProfiles(dir).find(p => p.name === "alpha")!.registration
  const key = hash("session", moved.slice(0, -6))
  selectClaude(dir, router, { event: "started", registration, key, directory: hash("cwd:all", "/tmp/q") })
  selectClaude(dir, router, { event: "limited", registration })
  const handoff = await selectClaudeAsync(dir, router, { key, resume: true, handoff: true, probe: true })
  assert.equal(handoff.transcript, join(alpha, "q", moved))

  const resume = (file: string) => selectClaudeAsync(dir, router, { key: hash("session", file.slice(0, -6)), resume: true })
  assert.deepEqual(await resume(forked), { error: "unknown_session" })
  writeFileSync(join(store, "p", forked), "one\n")
  assert.deepEqual(await resume(forked), { name: "beta", registration: claudeProfiles(dir).find(p => p.name === "beta")!.registration, transcript: undefined })
  selectClaude(dir, router, { event: "limited", registration })
  assert.equal((await resume(forked)).name, "beta")
})

test("a repeated rejection with the same or unknown reset survives an in-flight poll", t => {
  const { dir } = claudeFixture(t, ["alpha"])
  const router = new Router()
  const [{ registration }] = claudeProfiles(dir)
  const reset = Math.floor(Date.now() / 1000) + 7200
  const reject = (reset?: number) => {
    for (const model of [undefined, "opus"])
      selectClaude(dir, router, { event: "limited", registration, reset, model, rateLimitType: "five_hour" })
  }
  const available = { session: true, week: true, models: ["opus"] }
  for (const repeated of [reset, undefined]) {
    reject(reset)
    const before = pollCooldowns(dir, registration)!
    reject(repeated)
    reconcileClaudeCooldowns(dir, registration, before, available)
    const current = pollCooldowns(dir, registration)!
    assert.equal(current.size, 2)
    assert.deepEqual(claudeCooldowns(dir).get(registration), { retriesAt: reset * 1000, modelCooldowns: { opus: reset * 1000 } })
    reconcileClaudeCooldowns(dir, registration, current, available)
  }
  assert.equal(claudeCooldowns(dir).size, 0)
})

test("model-scoped cooldowns block only that model family and clear when reconciled", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()
  const [alpha, beta] = claudeProfiles(dir).map(p => p.registration)
  const reset = Math.floor(Date.now() / 1000) + 7200

  // Marking alpha limited for Fable blocks Fable on alpha, but not Opus, Haiku, or unscoped launches.
  selectClaude(dir, router, { event: "limited", registration: alpha, reset, model: "claude-fable-5-2" })
  assert.equal(selectClaude(dir, router, { model: "claude-fable-5-2" }).name, "beta")

  // Marking beta limited for Fable too exhausts Fable, while other models and default launches still succeed.
  selectClaude(dir, router, { event: "limited", registration: beta, reset, model: "fable" })
  const noFable = selectClaude(dir, router, { model: "claude-fable-5-2" })
  assert.equal(noFable.error, "no_capacity")
  assert.match(noFable.message!, /out of quota for claude-fable-5-2.*Opus, Sonnet, and Haiku still have quota — switch models to continue\.$/)
  assert.ok(selectClaude(dir, router, { model: "claude-opus-5-5" }).name)
  assert.ok(selectClaude(dir, router, { model: "claude-haiku-5-5" }).name)
  assert.ok(selectClaude(dir, router, {}).name)

  // A session owned by alpha can still resume on Opus, while Fable names the available alternatives.
  const id = randomUUID()
  const key = hash("session", id)
  const project = join(root, "alpha", "projects", "p")
  mkdirSync(project, { recursive: true, mode: 0o700 })
  writeFileSync(join(project, `${id}.jsonl`), "history\n", { mode: 0o600 })
  selectClaude(dir, router, { event: "started", registration: alpha, key, directory: hash("cwd:all", "/tmp/p") })
  assert.equal(selectClaude(dir, router, { key, resume: true, model: "claude-opus-5-5" }).name, "alpha")
  const pinnedLimited = selectClaude(dir, router, { key, resume: true, model: "claude-fable-5-2" })
  assert.equal(pinnedLimited.error, "session_limited")
  assert.match(pinnedLimited.message!, /This session's Claude account is out of quota for claude-fable-5-2.*Opus, Sonnet, and Haiku still have quota — switch models to continue\.$/)
  const handoffLimited = await selectClaudeAsync(dir, router, { key, resume: true, handoff: true, model: "claude-fable-5-2" })
  assert.equal(handoffLimited.error, "session_limited")
  assert.match(handoffLimited.message!, /^All 2 Claude accounts are out of quota for claude-fable-5-2.*Opus, Sonnet, and Haiku still have quota — switch models to continue\.$/)

  // Reconciling clears known Fable cooldown on beta and lets Fable resume via handoff.
  const recorded = (registration: string) => pollCooldowns(dir, registration)!
  reconcileClaudeCooldowns(dir, beta, recorded(beta), { session: false, week: false, models: ["fable"] })
  const moved = await selectClaudeAsync(dir, router, { key, resume: true, handoff: true, model: "claude-fable-5-2" })
  assert.equal(moved.name, "beta")

  // Reconciling clears known account cooldowns while preserving unknown (transient) cooldowns.
  selectClaude(dir, router, { event: "limited", registration: alpha, reset })
  selectClaude(dir, router, { event: "limited", registration: beta })
  reconcileClaudeCooldowns(dir, alpha, recorded(alpha), { session: true, week: true, models: [] })
  reconcileClaudeCooldowns(dir, beta, recorded(beta), { session: true, week: true, models: [] })
  assert.equal(selectClaude(dir, router, { model: "claude-opus-5-5" }).name, "alpha")
  assert.equal(selectClaude(dir, router, { model: "claude-opus-5-5" }).name, "alpha")
})

test("the Fable reserve applies to matching clients after rotating through eligible accounts", async t => {
  const { dir, root } = claudeFixture(t)
  const router = new Router()
  const path = join(dir, "claude-fallback.json")
  const checked = Date.now()
  const renews = checked + 3600_000
  const quota = (name: string, left: number, sonnet = 100) => replaceFile(join(root, name, "everyplace-quota.json"),
    JSON.stringify({ checked, week: { left: 3, renews }, models: { fable: { left, renews }, sonnet: { left: sonnet, renews } } }), 0o600)
  const sdk = { client: "sdk", model: "claude-fable-5-2" } as const
  const pick = () => selectClaude(dir, router, sdk)
  quota("alpha", 10)
  quota("beta", 11)
  replaceFile(path, JSON.stringify({ appliesTo: "sdk", remainingPercent: 10 }), 0o600)
  assert.equal(pick().name, "beta")
  quota("beta", 10)
  assert.equal(pick().fallbackModel, "claude-sonnet-5-5")
  assert.equal(selectClaude(dir, router, { ...sdk, client: "cli" }).fallbackModel, undefined)
  assert.equal(selectClaude(dir, router, { model: sdk.model }).fallbackModel, undefined)
  assert.equal(selectClaude(dir, router, { ...sdk, model: "opus" }).fallbackModel, undefined)
  quota("beta", 0, 0)
  quota("alpha", 10, 0)
  assert.equal(pick().name, "alpha")
  assert.equal(pick().fallbackModel, undefined)
  quota("alpha", 0, 0)
  assert.equal(pick().error, "no_capacity")
  quota("alpha", 0)
  assert.equal(pick().fallbackModel, "claude-sonnet-5-5")
  const old = new Date(checked - 21 * 60_000)
  utimesSync(path, old, old)
  assert.equal(pick().error, "no_capacity")
  replaceFile(path, "{", 0o600)
  assert.equal(pick().error, "no_capacity")
  replaceFile(path, JSON.stringify({ appliesTo: "all", remainingPercent: 0 }), 0o600)
  replaceFile(join(root, "beta", "everyplace-quota.json"),
    JSON.stringify({ checked, models: { fable: { left: 0, renews: checked - 1 } } }), 0o600)
  assert.equal(pick().name, "beta")
  assert.equal(pick().fallbackModel, undefined)
})

test("subagents leave a model the selected account has no quota for", t => {
  const { dir, root } = claudeFixture(t, ["alpha"])
  const router = new Router()
  const checked = Date.now()
  const renews = checked + 3600_000
  const quota = (fable: number, opus = 100) => replaceFile(join(root, "alpha", "everyplace-quota.json"),
    JSON.stringify({ checked, week: { left: 20, renews }, models: { fable: { left: fable, renews }, opus: { left: opus, renews } } }), 0o600)
  replaceFile(join(root, "alpha", "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-fable-5-2" } }), 0o600)
  const pick = (model = "claude-opus-5-5") => selectClaude(dir, router, { client: "sdk", model })
  quota(30)
  assert.equal(pick().subagentModel, undefined)
  quota(0)
  assert.equal(pick().subagentModel, "claude-opus-5-5")
  assert.equal(pick("claude-haiku-5-5").subagentModel, "claude-haiku-5-5")
  assert.equal(selectClaude(dir, router, { model: "claude-opus-5-5" }).subagentModel, undefined)
  replaceFile(join(dir, "claude-fallback.json"), JSON.stringify({ appliesTo: "all", remainingPercent: 0 }), 0o600)
  assert.equal(pick().subagentModel, "claude-sonnet-5-5")
  quota(30)
  replaceFile(join(dir, "claude-fallback.json"), JSON.stringify({ appliesTo: "all", remainingPercent: 50 }), 0o600)
  assert.equal(pick().subagentModel, "claude-sonnet-5-5")
  quota(0, 0)
  replaceFile(join(dir, "claude-fallback.json"), "[]", 0o600)
  assert.equal(pick("claude-sonnet-5-5").subagentModel, "claude-sonnet-5-5")
})

test("the Fable alias respects versioned quota readings during rotation and fallback", t => {
  const { dir, root } = claudeFixture(t)
  const router = new Router()
  const checked = Date.now()
  const quota = (name: string, left: number) => replaceFile(join(root, name, "everyplace-quota.json"),
    JSON.stringify({ checked, models: { "claude-fable-5-2": { left, renews: checked + 3600_000 } } }), 0o600)
  const pick = () => selectClaude(dir, router, { client: "cli", model: "fable" })
  replaceFile(join(dir, "claude-fallback.json"), JSON.stringify({ appliesTo: "cli", remainingPercent: 10 }), 0o600)
  quota("alpha", 0)
  quota("beta", 11)
  assert.equal(pick().name, "beta")
  quota("beta", 10)
  assert.equal(pick().fallbackModel, "claude-sonnet-5-5")
  quota("beta", 0)
  assert.equal(pick().fallbackModel, "claude-sonnet-5-5")
})

test("ordered rules skip untriggered thresholds and unavailable targets, then switch once", t => {
  const { dir, root } = claudeFixture(t)
  const router = new Router()
  const checked = Date.now()
  const renews = checked + 3600_000
  const quota = (name: string, left: number) => replaceFile(join(root, name, "everyplace-quota.json"),
    JSON.stringify({ checked, week: { left: 2, renews }, models: { "claude-opus-5-5": { left, renews } } }), 0o600)
  const pick = (client: "cli" | "sdk") => selectClaude(dir, router, { client, model: "opus" })
  const low = { from: "opus", to: "haiku", appliesTo: "all", remainingPercent: 10 }
  const sdk = { ...low, to: "sonnet", appliesTo: "sdk", remainingPercent: 20 }
  const reverse = { ...low, from: "sonnet", to: "opus" }
  const file = join(dir, "claude-fallback.json")
  replaceFile(file, JSON.stringify([low, sdk, reverse]), 0o600)
  quota("alpha", 1)
  quota("beta", 21)
  assert.equal(pick("sdk").name, "beta")
  quota("beta", 20)
  assert.equal(pick("cli").name, "beta")
  assert.equal(pick("sdk").fallbackModel, "claude-sonnet-5-5")
  quota("beta", 10)
  assert.equal(pick("sdk").fallbackModel, "claude-haiku-5-5")
  replaceFile(file, JSON.stringify([sdk, low, reverse]), 0o600)
  assert.equal(pick("sdk").fallbackModel, "claude-sonnet-5-5")
  assert.equal(pick("cli").fallbackModel, "claude-haiku-5-5")
  for (const { registration } of claudeProfiles(dir))
    selectClaude(dir, router, { event: "limited", registration, model: "sonnet" })
  assert.equal(pick("sdk").fallbackModel, "claude-haiku-5-5")
  replaceFile(file, JSON.stringify([low, { ...sdk, to: "unknown" }]), 0o600)
  assert.equal(pick("sdk").fallbackModel, undefined)
})

test("pinned resumes skip fallback models available only on another account", t => {
  const { dir } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()
  const key = hash("session", randomUUID())
  const registration = selectClaude(dir, router, { key }).registration!
  const rules = ["opus", "sonnet"].map(to => ({ from: "fable", to, appliesTo: "cli", remainingPercent: 0 }))
  replaceFile(join(dir, "claude-fallback.json"), JSON.stringify(rules), 0o600)
  for (const profile of claudeProfiles(dir))
    selectClaude(dir, router, { event: "limited", registration: profile.registration, model: "fable" })
  selectClaude(dir, router, { event: "limited", registration, model: "opus" })
  const resume = { key, resume: true, client: "cli", model: "fable" } as const
  assert.equal(selectClaude(dir, router, { ...resume, canHandoff: true }).error, "session_limited")
  const pinned = selectClaude(dir, router, resume)
  assert.equal(pinned.fallbackModel, "claude-sonnet-5-5")
  assert.equal(pinned.registration, registration)
})

test("T3 can resume on Sonnet in the same account only with a saved transcript and an SDK rule", async t => {
  const { dir, root } = claudeFixture(t, ["alpha"])
  const router = new Router()
  const sessionId = randomUUID()
  const key = hash("session", sessionId)
  const model = "fable"
  const registration = selectClaude(dir, router, { key, model }).registration!
  const ready = () => recoverClaude({ sessionId, model }, input => selectClaudeAsync(dir, router, input))
  const path = join(dir, "claude-fallback.json")
  replaceFile(path, JSON.stringify({ appliesTo: "sdk", remainingPercent: 0 }), 0o600)
  selectClaude(dir, router, { event: "limited", registration, model, reset: Math.floor(Date.now() / 1000) + 3600 })
  assert.equal(await ready(), false)
  const project = join(root, "alpha", "projects", "test")
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, sessionId + ".jsonl"), "{}\n")
  assert.equal(await ready(), true)
  const resumed = await selectClaudeAsync(dir, router, { key, model, resume: true, client: "sdk", handoff: true })
  assert.equal(resumed.fallbackModel, "claude-sonnet-5-5")
  assert.equal(resumed.registration, registration)
  assert.equal(selectClaude(dir, router, { key, model: "sonnet", resume: true }).registration, registration)
  replaceFile(path, JSON.stringify([{ from: model, to: "opus", appliesTo: "sdk", remainingPercent: 0 }]), 0o600)
  assert.equal(await ready(), true)
  const retry = await selectClaudeAsync(dir, router, { key, model, resume: true, client: "sdk", handoff: true })
  assert.equal(retry.fallbackModel, "claude-opus-5-5")
  assert.equal(retry.transcript, resumed.transcript)
  rmSync(path)
  assert.equal(await ready(), false)
  assert.equal(selectClaude(dir, router, { key, model, resume: true, client: "sdk" }).error, "session_limited")
})

test("a five-hour update leaves pending Sonnet usage until Sonnet refreshes", t => {
  const { dir, root } = claudeFixture(t)
  const now = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now })
  const router = new Router()
  const pick = () => selectClaude(dir, router, { model: "sonnet" }).name
  const update = (sonnet: number) => replaceFile(join(root, "alpha", "everyplace-quota.json"), JSON.stringify({
    checked: Date.now(), session: { left: 80, renews: now + 3600000 },
    models: { sonnet: { left: 4, renews: now + 86400000 } }, modelChecked: { sonnet },
  }), 0o600)
  update(now)
  assert.deepEqual([pick(), pick()], ["alpha", "alpha"])
  t.mock.timers.tick(100)
  update(now)
  assert.equal(pick(), "beta")
  update(Date.now())
  assert.equal(pick(), "alpha")
})

test("cached claude-fallback.json and settings.json reflect immediate edits, symlinks, and removals", async t => {
  const { dir, root } = claudeFixture(t, ["alpha"])
  const router = new Router()
  const now = Date.now()
  const renews = now + 3600_000
  replaceFile(join(root, "alpha", "everyplace-quota.json"), JSON.stringify({
    checked: now,
    week: { left: 50, renews },
    models: { fable: { left: 5, renews }, opus: { left: 0, renews }, sonnet: { left: 80, renews } },
  }), 0o600)

  const fallbackPath = join(dir, "claude-fallback.json")
  const settingsTarget = join(dir, "shared-settings.json")
  const settingsPath = join(root, "alpha", "settings.json")
  writeFileSync(fallbackPath, JSON.stringify({ appliesTo: "sdk", remainingPercent: 10 }), { mode: 0o600 })
  writeFileSync(settingsTarget, JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-opus-5-5" } }), { mode: 0o600 })
  symlinkSync(settingsTarget, settingsPath)

  // Age files past RACY_MS so both caches populate as steady-state clean hits.
  await new Promise(resolve => setTimeout(resolve, 30))
  const pick = (model = "claude-fable-5-2") => selectClaude(dir, router, { client: "sdk", model })
  const first = pick()
  assert.equal(first.fallbackModel, "claude-sonnet-5-5")
  assert.equal(first.subagentModel, "claude-sonnet-5-5")

  // In-place edit of symlinked settings.json target updates subagent routing immediately.
  writeFileSync(settingsTarget, JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-5" } }), { mode: 0o600 })
  assert.equal(pick().subagentModel, undefined)
  // Immediate second in-place edit within the racy window also takes effect.
  writeFileSync(settingsTarget, JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-opus-5-5" } }), { mode: 0o600 })
  assert.equal(pick().subagentModel, "claude-sonnet-5-5")
  rmSync(settingsPath)
  assert.equal(pick().subagentModel, undefined)

  // In-place edit and removal of claude-fallback.json invalidate cache immediately.
  writeFileSync(fallbackPath, JSON.stringify({ appliesTo: "sdk", remainingPercent: 1 }), { mode: 0o600 })
  assert.equal(pick().fallbackModel, undefined)
  writeFileSync(fallbackPath, JSON.stringify({ appliesTo: "sdk", remainingPercent: 9 }), { mode: 0o600 })
  assert.equal(pick().fallbackModel, "claude-sonnet-5-5")
  rmSync(fallbackPath)
  assert.equal(pick().fallbackModel, undefined)
})

test("a selection reads the state of signed-in accounts only, through their primary keys", t => {
  const { dir } = claudeFixture(t)
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare")
  const router = new Router()
  const [alpha, beta] = claudeProfiles(dir).map(p => p.registration)
  const keys = { [alpha]: hash("session", randomUUID()), [beta]: hash("session", randomUUID()) }
  for (const registration of [alpha, beta])
    selectClaude(dir, router, { event: "started", registration, key: keys[registration], directory: hash("cwd:all", registration) })
  const sql = prepare.mock.calls.map(call => String(call.arguments[0])).find(text => text.includes("json_each"))!
  prepare.mock.restore()

  const db = new DatabaseSync(join(dir, "claude-rotation.db"))
  t.after(() => db.close())
  const now = Date.now()
  const turn = db.prepare("INSERT OR REPLACE INTO selections VALUES (?, ?)")
  const cooldown = db.prepare("INSERT OR REPLACE INTO cooldowns (profile, cooldown, known) VALUES (?, ?, 1)")
  // Accounts that signed out leave rows behind.
  for (let i = 0; i < 200; i++) {
    turn.run(`gone-${i}`, now + i)
    cooldown.run(`gone-${i}`, now + 600_000)
  }
  const states = (registrations: string[]) => db.prepare(sql).all(JSON.stringify(registrations)).map(row => ({ ...row }))
  const resume = (registration: string) => selectClaude(dir, router, { key: keys[registration], resume: true, probe: true, model: "opus" })

  assert.deepEqual(states([alpha, beta]), [alpha, beta].map(profile => ({ profile, turn: null, cooldown: null })))
  assert.deepEqual([resume(alpha).registration, resume(beta).registration], [alpha, beta])

  // Alpha has both rows and its limit has ended. Beta has only a cooldown, which still counts.
  turn.run(alpha, 7)
  cooldown.run(alpha, now - 1)
  cooldown.run(beta, now + 600_000)
  assert.deepEqual(states([alpha, beta]), [{ profile: alpha, turn: 7, cooldown: now - 1 }, { profile: beta, turn: null, cooldown: now + 600_000 }])
  assert.equal(resume(alpha).registration, alpha)
  assert.equal(resume(beta).error, "session_limited")

  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("[]").map(row => String(row.detail))
  assert.equal(plan.length, 3, plan.join(" | "))
  assert.match(plan[0], /^SCAN json_each VIRTUAL TABLE/)
  assert.match(plan[1], /^SEARCH selections USING INDEX sqlite_autoindex_selections_1 \(profile=\?\)/)
  assert.match(plan[2], /^SEARCH cooldowns USING INDEX sqlite_autoindex_cooldowns_1 \(profile=\?\)/)
})

test("a pool with no accounts has no state to read and no capacity", t => {
  const { dir } = claudeFixture(t, [])
  const router = new Router()
  assert.equal(selectClaude(dir, router, { model: "opus" }).error, "no_capacity")
  assert.equal(selectClaude(dir, router, { key: hash("session", randomUUID()), resume: true, model: "opus" }).error, "unknown_session")
})

test("read-only rotation queries skip SQLite maintenance while writes still run it when due", t => {
  const { dir } = claudeFixture(t, ["alpha"])
  const router = new Router()
  const { registration } = selectClaude(dir, router, { model: "sonnet" })
  const dbPath = join(dir, "claude-rotation.db")
  const ext = new DatabaseSync(dbPath)
  t.after(() => ext.close())
  const before = (ext.prepare("SELECT at FROM store_maintenance WHERE name = 'rotation'").get() as { at: number }).at
  const backdated = before - 3_600_000
  ext.prepare("UPDATE store_maintenance SET at = ? WHERE name = 'rotation'").run(backdated)

  // Read-only queries do not trigger maintain().
  assert.equal(claudeIdle(dir, registration!, Date.now() + 1000), true)
  assert.equal(claudeCooldowns(dir).size, 0)
  assert.equal((ext.prepare("SELECT at FROM store_maintenance WHERE name = 'rotation'").get() as { at: number }).at, backdated)

  // A write query notices external change / due maintenance and runs maintain().
  selectClaude(dir, router, { model: "sonnet" })
  assert.ok((ext.prepare("SELECT at FROM store_maintenance WHERE name = 'rotation'").get() as { at: number }).at > backdated)
})

test("symlinked accounts share one transcript index and deduplicate folder scans", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta", "gamma"])
  const store = join(dir, "shared-projects")
  mkdirSync(store, { recursive: true, mode: 0o700 })
  const folderCount = 12
  const ids: string[] = []
  for (let i = 0; i < folderCount; i++) {
    const folder = join(store, `proj-${i}`)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    ids.push(id)
    writeFileSync(join(folder, `${id}.jsonl`), "history\n", { mode: 0o600 })
  }
  for (const name of ["alpha", "beta", "gamma"]) {
    symlinkSync(store, join(root, name, "projects"))
  }
  await new Promise(resolve => setTimeout(resolve, 30))

  const router = new Router()
  const missingKey = hash("session", randomUUID())
  const hitKey = hash("session", ids[5])

  const readdirMock = t.mock.method(fsp, "readdir")
  const lstatMock = t.mock.method(fsp, "lstat")

  // Cold unowned miss across 3 symlinked accounts scans the shared root once, not 3x.
  assert.equal((await selectClaudeAsync(dir, router, { key: missingKey, resume: true, probe: true })).error, "unknown_session")
  assert.equal(readdirMock.mock.callCount(), 1 + folderCount)
  assert.equal(lstatMock.mock.callCount(), folderCount)

  // Warm unowned miss across 3 symlinked accounts skips all readdirs and stats each folder once.
  readdirMock.mock.resetCalls()
  lstatMock.mock.resetCalls()
  assert.equal((await selectClaudeAsync(dir, router, { key: missingKey, resume: true, probe: true })).error, "unknown_session")
  assert.equal(readdirMock.mock.callCount(), 0)
  assert.equal(lstatMock.mock.callCount(), folderCount)

  // Warm unowned hit across 3 symlinked accounts finds the session with 0 readdirs and folderCount + 1 lstats.
  readdirMock.mock.resetCalls()
  lstatMock.mock.resetCalls()
  const hit = await selectClaudeAsync(dir, router, { key: hitKey, resume: true })
  assert.ok(hit.name && hit.registration)
  assert.equal(readdirMock.mock.callCount(), 0)
  assert.equal(lstatMock.mock.callCount(), folderCount + 1)

  // Sync selection also deduplicates symlinked accounts onto the shared realpath index.
  closeClaudeRotation(dir)
  const storePrefix = store + "/"
  const readdirSyncMock = t.mock.method(fs, "readdirSync")
  const lstatSyncMock = t.mock.method(fs, "lstatSync")
  const storeCalls = (mock: { mock: { calls: ReadonlyArray<{ arguments: readonly unknown[] }> } }) =>
    mock.mock.calls.filter(c => {
      const arg = String(c.arguments[0])
      return arg === store || arg.startsWith(storePrefix)
    }).length

  assert.equal(selectClaude(dir, router, { key: missingKey, resume: true, probe: true }).error, "unknown_session")
  assert.equal(storeCalls(readdirSyncMock), 1 + folderCount)
  assert.equal(storeCalls(lstatSyncMock), folderCount)

  readdirSyncMock.mock.resetCalls()
  lstatSyncMock.mock.resetCalls()
  assert.equal(selectClaude(dir, router, { key: missingKey, resume: true, probe: true }).error, "unknown_session")
  assert.equal(storeCalls(readdirSyncMock), 0)
  assert.equal(storeCalls(lstatSyncMock), folderCount)
})

test("transcript index picks up symlink retargeting, moved files, deleted files, and broken symlinks immediately", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()
  const alphaHome = join(root, "alpha")
  const alphaProjects = join(alphaHome, "projects")
  const alphaReg = claudeProfiles(dir).find(p => p.name === "alpha")!.registration

  const storeA = join(dir, "store-a")
  const storeB = join(dir, "store-b")
  mkdirSync(join(storeA, "p1"), { recursive: true, mode: 0o700 })
  mkdirSync(join(storeA, "p2"), { recursive: true, mode: 0o700 })
  mkdirSync(join(storeB, "q1"), { recursive: true, mode: 0o700 })

  const id1 = randomUUID()
  const key1 = hash("session", id1)
  const id2 = randomUUID()
  const key2 = hash("session", id2)

  writeFileSync(join(storeA, "p1", `${id1}.jsonl`), "history-1\n", { mode: 0o600 })
  writeFileSync(join(storeB, "q1", `${id2}.jsonl`), "history-2\n", { mode: 0o600 })
  symlinkSync(storeA, alphaProjects)

  selectClaude(dir, router, { event: "started", registration: alphaReg, key: key1, directory: hash("cwd:all", "/tmp/1") })
  selectClaude(dir, router, { event: "started", registration: alphaReg, key: key2, directory: hash("cwd:all", "/tmp/2") })
  selectClaude(dir, router, { event: "limited", registration: alphaReg })

  await new Promise(resolve => setTimeout(resolve, 30))
  const probe = (key: string) => selectClaudeAsync(dir, router, { key, resume: true, handoff: true, probe: true })

  // Initial lookup resolves through symlink and preserves the caller's symlink path.
  assert.equal((await probe(key1)).transcript, join(alphaProjects, "p1", `${id1}.jsonl`))

  // Moving the transcript to another project folder updates the index immediately.
  renameSync(join(storeA, "p1", `${id1}.jsonl`), join(storeA, "p2", `${id1}.jsonl`))
  assert.equal((await probe(key1)).transcript, join(alphaProjects, "p2", `${id1}.jsonl`))

  // Retargeting the projects symlink to storeB switches immediately.
  rmSync(alphaProjects)
  symlinkSync(storeB, alphaProjects)
  assert.equal((await probe(key1)).error, "session_limited")
  assert.equal((await probe(key2)).transcript, join(alphaProjects, "q1", `${id2}.jsonl`))

  // Deleting the transcript fails closed immediately.
  rmSync(join(storeB, "q1", `${id2}.jsonl`))
  assert.equal((await probe(key2)).error, "session_limited")

  // Broken symlink fails closed cleanly without throwing.
  rmSync(alphaProjects)
  symlinkSync(join(dir, "does-not-exist"), alphaProjects)
  assert.equal((await probe(key2)).error, "session_limited")
})

test("concurrent async lookups on a shared root serialize cold builds without duplicating scans", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta", "gamma"])
  const store = join(dir, "shared-concurrent")
  mkdirSync(store, { recursive: true, mode: 0o700 })
  const folderCount = 10
  const ids: string[] = []
  for (let i = 0; i < folderCount; i++) {
    const folder = join(store, `p-${i}`)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    ids.push(id)
    writeFileSync(join(folder, `${id}.jsonl`), "history\n", { mode: 0o600 })
  }
  for (const name of ["alpha", "beta", "gamma"]) {
    symlinkSync(store, join(root, name, "projects"))
  }
  await new Promise(resolve => setTimeout(resolve, 30))

  const router = new Router()
  const readdirMock = t.mock.method(fsp, "readdir")

  const [miss, hit1, hit2] = await Promise.all([
    selectClaudeAsync(dir, router, { key: hash("session", randomUUID()), resume: true, probe: true }),
    selectClaudeAsync(dir, router, { key: hash("session", ids[2]), resume: true }),
    selectClaudeAsync(dir, router, { key: hash("session", ids[7]), resume: true }),
  ])

  assert.equal(miss.error, "unknown_session")
  assert.ok(hit1.name && hit1.registration)
  assert.ok(hit2.name && hit2.registration)
  assert.equal(readdirMock.mock.callCount(), 1 + folderCount)
})

test("failed transcript scans drain folder workers before reporting the error", async t => {
  const { dir, root } = claudeFixture(t, ["alpha"])
  const projects = join(root, "alpha", "projects")
  for (const name of ["a", "b"]) mkdirSync(join(projects, name), { recursive: true })

  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" })
  const original = fsp.lstat
  let calls = 0
  let completed = 0
  t.mock.method(fsp, "lstat", async (path: string) => {
    if (++calls === 1) throw denied
    const stat = await original(path)
    completed++
    return stat
  })

  const lookup = () => selectClaudeAsync(dir, new Router(), { key: hash("session", randomUUID()), resume: true, probe: true })
  await assert.rejects(lookup(), denied)
  assert.equal(completed, 1)
  assert.equal((await lookup()).error, "unknown_session")
})

test("concurrent handoff probes coalesce onto one trailing scan while preserving freshness, tamper detection, and error isolation", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const store = join(dir, "shared-coalesce")
  mkdirSync(store, { recursive: true, mode: 0o700 })
  const folderCount = 20
  const ids: string[] = []
  for (let i = 0; i < folderCount; i++) {
    const folder = join(store, `p-${String(i).padStart(2, "0")}`)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (i < 8) {
      const id = randomUUID()
      ids.push(id)
      writeFileSync(join(folder, `${id}.jsonl`), "history\n", { mode: 0o600 })
    }
  }
  for (const name of ["alpha", "beta"]) symlinkSync(store, join(root, name, "projects"))
  await new Promise(resolve => setTimeout(resolve, 30))

  const router = new Router()
  const alpha = claudeProfiles(dir).find(p => p.name === "alpha")!
  for (const id of ids) {
    selectClaude(dir, router, { event: "started", registration: alpha.registration, key: hash("session", id), directory: hash("cwd:all", "/tmp") })
  }
  selectClaude(dir, router, { event: "limited", registration: alpha.registration })

  // Warm the shared transcript index once.
  const probe = (id: string) => selectClaudeAsync(dir, router, { key: hash("session", id), resume: true, handoff: true, probe: true })
  assert.ok((await probe(ids[0])).transcript)

  // 8 concurrent handoffs should coalesce into at most 2 scans (in-flight + 1 trailing), not 8 serial scans.
  const lstatMock = t.mock.method(fsp, "lstat")
  const results = await Promise.all(ids.map(probe))
  assert.equal(results.filter(r => r.transcript).length, ids.length)
  assert.ok(
    lstatMock.mock.callCount() <= 2 * folderCount + ids.length,
    `expected <= ${2 * folderCount + ids.length} lstats for 8 concurrent probes, got ${lstatMock.mock.callCount()}`,
  )
  lstatMock.mock.restore()

  // Mid-scan freshness + duplicate tamper detection: a new file and a duplicate written while scan 1 is in-flight
  // must both be observed by callers that coalesce onto the trailing scan.
  const freshId = randomUUID()
  const dupId = ids[0]
  selectClaude(dir, router, { event: "started", registration: alpha.registration, key: hash("session", freshId), directory: hash("cwd:all", "/tmp") })

  let releaseScan1!: () => void
  const scan1Paused = new Promise<void>(resolve => { releaseScan1 = resolve })
  let enteredScan1!: () => void
  const atScan1 = new Promise<void>(resolve => { enteredScan1 = resolve })
  const origLstat = fsp.lstat
  let paused = false
  const holdMock = t.mock.method(fsp, "lstat", async (path: string) => {
    if (!paused && String(path).startsWith(store + "/")) {
      paused = true
      enteredScan1()
      await scan1Paused
    }
    return origLstat(path)
  })

  const p1 = probe(ids[1])
  await atScan1
  // Write a brand-new transcript and a duplicate while scan 1 is paused mid-flight.
  writeFileSync(join(store, "p-00", `${freshId}.jsonl`), "new\n", { mode: 0o600 })
  writeFileSync(join(store, "p-01", `${dupId}.jsonl`), "dup\n", { mode: 0o600 })
  const pFresh = probe(freshId)
  const pDup = probe(dupId)
  releaseScan1()

  const [r1, rFresh, rDup] = await Promise.all([p1, pFresh, pDup])
  holdMock.mock.restore()
  assert.ok(r1.transcript)
  assert.equal(rFresh.transcript, join(root, "alpha", "projects", "p-00", `${freshId}.jsonl`))
  assert.equal(rDup.error, "session_limited")
  rmSync(join(store, "p-01", `${dupId}.jsonl`))

  // Error isolation: if scan 1 rejects, callers coalesced onto the trailing scan still succeed.
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" })
  let releaseFail!: () => void
  const failGate = new Promise<void>(resolve => { releaseFail = resolve })
  let enteredFail!: () => void
  const atFail = new Promise<void>(resolve => { enteredFail = resolve })
  let failedOnce = false
  const failMock = t.mock.method(fsp, "lstat", async (path: string) => {
    if (!failedOnce && String(path).startsWith(store + "/")) {
      failedOnce = true
      enteredFail()
      await failGate
      throw denied
    }
    return origLstat(path)
  })

  const f1 = probe(ids[2])
  await atFail
  const f2 = probe(ids[3])
  const f3 = probe(ids[4])
  releaseFail()

  await assert.rejects(f1, denied)
  const [ok2, ok3] = await Promise.all([f2, f3])
  failMock.mock.restore()
  assert.ok(ok2.transcript)
  assert.ok(ok3.transcript)
})

test("direct sessionId probe finds transcripts across 250 project dirs with 0 subdir readdirs, preserves duplicate/tamper checks, and falls back on unsafe or mismatched sessionId", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const alphaHome = join(root, "alpha")
  const alphaProjects = join(alphaHome, "projects")
  mkdirSync(alphaProjects, { recursive: true, mode: 0o700 })

  const folderCount = 250
  const targetId = randomUUID()
  const targetKey = hash("session", targetId)
  for (let i = 0; i < folderCount; i++) {
    const folder = join(alphaProjects, `proj-${String(i).padStart(3, "0")}`)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    writeFileSync(join(folder, `${randomUUID()}.jsonl`), "noise\n", { mode: 0o600 })
    if (i === 137) {
      writeFileSync(join(folder, `${targetId}.jsonl`), "history\n", { mode: 0o600 })
    }
  }

  const router = new Router()
  const alpha = claudeProfiles(dir).find(p => p.name === "alpha")!
  const targetFile = join(alphaProjects, "proj-137", `${targetId}.jsonl`)

  const readdirMock = t.mock.method(fsp, "readdir")
  const lstatMock = t.mock.method(fsp, "lstat")

  // 1. Cold unowned --resume with valid sessionId probes directly: 1 root readdir, 0 project subdir readdirs, 250 lstats.
  const resumed = await selectClaudeAsync(dir, router, { key: targetKey, sessionId: targetId, resume: true, probe: true })
  assert.equal(resumed.registration, alpha.registration)
  assert.equal(readdirMock.mock.callCount(), 1)
  assert.equal(lstatMock.mock.callCount(), folderCount)

  // 2. Owned session handoff with valid sessionId also probes directly with 0 project subdir readdirs.
  selectClaude(dir, router, { event: "started", registration: alpha.registration, key: targetKey, directory: hash("cwd:all", "/tmp") })
  selectClaude(dir, router, { event: "limited", registration: alpha.registration })

  readdirMock.mock.resetCalls()
  lstatMock.mock.resetCalls()
  const handoff = await selectClaudeAsync(dir, router, { key: targetKey, sessionId: targetId, resume: true, handoff: true, probe: true })
  assert.equal(handoff.transcript, targetFile)
  assert.equal(readdirMock.mock.callCount(), 1)
  assert.equal(lstatMock.mock.callCount(), folderCount)

  // 3. Duplicate in a sibling project dir (even empty) is STILL caught by direct probe.
  const dupFile = join(alphaProjects, "proj-249", `${targetId}.jsonl`)
  writeFileSync(dupFile, "", { mode: 0o600 })
  assert.equal((await selectClaudeAsync(dir, router, { key: targetKey, sessionId: targetId, resume: true, handoff: true, probe: true })).error, "session_limited")
  rmSync(dupFile)
  assert.equal((await selectClaudeAsync(dir, router, { key: targetKey, sessionId: targetId, resume: true, handoff: true, probe: true })).transcript, targetFile)

  // 4. Hardlink tamper is STILL rejected by direct probe.
  const hardlink = join(alphaHome, "hardlink")
  linkSync(targetFile, hardlink)
  assert.equal((await selectClaudeAsync(dir, router, { key: targetKey, sessionId: targetId, resume: true, handoff: true, probe: true })).error, "session_limited")
  rmSync(hardlink)

  // 5. Symlink tamper is STILL rejected by direct probe.
  const decoy = join(alphaHome, "decoy")
  writeFileSync(decoy, "secret\n", { mode: 0o600 })
  rmSync(targetFile)
  symlinkSync(decoy, targetFile)
  assert.equal((await selectClaudeAsync(dir, router, { key: targetKey, sessionId: targetId, resume: true, handoff: true, probe: true })).error, "session_limited")
  rmSync(targetFile)
  writeFileSync(targetFile, "history\n", { mode: 0o600 })

  // 6. Path-traversal and mismatched sessionId fall back cleanly to hash-indexed scan without probing traversal paths.
  for (const badSessionId of ["../evil", "a/b", "..\\evil", "not-a-uuid", randomUUID()]) {
    readdirMock.mock.resetCalls()
    lstatMock.mock.resetCalls()
    const fallback = await selectClaudeAsync(dir, router, {
      key: targetKey,
      sessionId: badSessionId,
      resume: true,
      handoff: true,
      probe: true,
    })
    assert.equal(fallback.transcript, targetFile, `fallback failed for ${badSessionId}`)
    for (const call of lstatMock.mock.calls) {
      assert.equal(String(call.arguments[0]).includes("evil"), false)
    }
  }

  // 7. Raw sessionId is never persisted to SQLite.
  closeClaudeRotation(dir)
  const dbBytes = readFileSync(join(dir, "claude-rotation.db")).toString("latin1")
  assert.equal(dbBytes.includes(targetId), false)
})

test("hasClaudeRegistration fast-path fails closed on logout, tamper, and chmod, and discovers newly added accounts", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta", "gamma"])
  const router = new Router()
  const profiles = claudeProfiles(dir)
  const alphaReg = profiles.find(p => p.name === "alpha")!.registration
  const betaReg = profiles.find(p => p.name === "beta")!.registration
  const gammaReg = profiles.find(p => p.name === "gamma")!.registration

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(hasClaudeRegistration(dir, alphaReg), true)
  assert.equal(hasClaudeRegistration(dir, betaReg), true)

  // Newly added account (not yet in registrationIndex) is discovered via fallback scan.
  const deltaHome = join(root, "delta")
  mkdirSync(deltaHome, { mode: 0o700 })
  const deltaLaunch = join(deltaHome, "launch.mjs")
  writeFileSync(deltaLaunch, "", { mode: 0o700 })
  const deltaStat = lstatSync(deltaLaunch)
  const deltaReg = createHash("sha256").update(JSON.stringify(["delta", deltaStat.ino, deltaStat.birthtimeMs])).digest("hex")
  assert.equal(hasClaudeRegistration(dir, deltaReg), true)
  assert.deepEqual(selectClaude(dir, router, { event: "limited", registration: deltaReg }), {})

  // Logged-out account (launch.mjs deleted) fails closed.
  const alphaLaunch = join(root, "alpha", "launch.mjs")
  rmSync(alphaLaunch)
  assert.equal(hasClaudeRegistration(dir, alphaReg), false)
  assert.throws(() => selectClaude(dir, router, { event: "limited", registration: alphaReg }), /Unknown Claude account/)

  // Recreated launch.mjs has a new inode/birthtime: old registration still fails closed.
  writeFileSync(alphaLaunch, "replacement", { mode: 0o700 })
  assert.equal(hasClaudeRegistration(dir, alphaReg), false)
  assert.throws(() => selectClaude(dir, router, { event: "limited", registration: alphaReg }), /Unknown Claude account/)

  // Tampered launch.mjs replaced with symlink fails closed.
  const decoy = join(root, "decoy.mjs")
  writeFileSync(decoy, "", { mode: 0o700 })
  const betaLaunch = join(root, "beta", "launch.mjs")
  rmSync(betaLaunch)
  symlinkSync(decoy, betaLaunch)
  assert.equal(hasClaudeRegistration(dir, betaReg), false)
  assert.throws(() => selectClaude(dir, router, { event: "limited", registration: betaReg }), /Unknown Claude account/)

  // Chmodded home directory fails closed, and recovers when restored.
  const gammaHome = join(root, "gamma")
  chmodSync(gammaHome, 0o777)
  assert.equal(hasClaudeRegistration(dir, gammaReg), false)
  assert.throws(() => selectClaude(dir, router, { event: "limited", registration: gammaReg }), /Unknown Claude account/)
  chmodSync(gammaHome, 0o700)
  assert.equal(hasClaudeRegistration(dir, gammaReg), true)

  // Chmodded root or pool dir fails closed.
  chmodSync(root, 0o777)
  assert.equal(hasClaudeRegistration(dir, gammaReg), false)
  chmodSync(root, 0o700)
  chmodSync(dir, 0o777)
  assert.throws(() => hasClaudeRegistration(dir, gammaReg), /private, owner-only pool directory/)
  chmodSync(dir, 0o700)

  // Async started & limited hooks use fast-path registration check and persist state.
  const sessKey = hash("session", randomUUID())
  const cwdKey = hash("cwd:all", "/tmp/hook-fast")
  assert.deepEqual(await selectClaudeAsync(dir, router, {
    event: "started",
    registration: gammaReg,
    key: sessKey,
    directory: cwdKey,
  }), {})
  assert.equal((await selectClaudeAsync(dir, router, { key: sessKey, resume: true })).registration, gammaReg)
  assert.deepEqual(await selectClaudeAsync(dir, router, { event: "limited", registration: gammaReg }), {})
  assert.equal((await selectClaudeAsync(dir, router, { key: sessKey, resume: true })).error, "session_limited")
})

test("incremental dirty-folder diff preserves duplicate UUID Set promotion/demotion and probeTranscriptRootAsync exits early on duplicates", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()
  const alphaHome = join(root, "alpha")
  const alphaProjects = join(alphaHome, "projects")
  const projA = join(alphaProjects, "proj-a")
  const projB = join(alphaProjects, "proj-b")
  const projC = join(alphaProjects, "proj-c")
  mkdirSync(projA, { recursive: true, mode: 0o700 })
  mkdirSync(projB, { recursive: true, mode: 0o700 })
  mkdirSync(projC, { recursive: true, mode: 0o700 })

  const alphaReg = claudeProfiles(dir).find(p => p.name === "alpha")!.registration
  const stableIds = Array.from({ length: 15 }, () => randomUUID())
  for (const id of stableIds) {
    writeFileSync(join(projA, `${id}.jsonl`), "stable\n", { mode: 0o600 })
  }
  const targetId = randomUUID()
  const targetKey = hash("session", targetId)
  const fileA = join(projA, `${targetId}.jsonl`)
  const fileB = join(projB, `${targetId}.jsonl`)
  const fileC = join(projC, `${targetId}.jsonl`)
  writeFileSync(fileA, "primary\n", { mode: 0o600 })

  const stableKey = hash("session", stableIds[0])
  selectClaude(dir, router, { event: "started", registration: alphaReg, key: targetKey, directory: hash("cwd:all", "/tmp/t") })
  selectClaude(dir, router, { event: "started", registration: alphaReg, key: stableKey, directory: hash("cwd:all", "/tmp/s") })
  selectClaude(dir, router, { event: "limited", registration: alphaReg })

  const probe = (key: string) => selectClaudeAsync(dir, router, { key, resume: true, handoff: true, probe: true })

  // Warm the hash index past the racy window.
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal((await probe(targetKey)).transcript, fileA)
  assert.equal((await probe(stableKey)).transcript, join(projA, `${stableIds[0]}.jsonl`))

  // Promote string -> Set(2) via dirty proj-b.
  writeFileSync(fileB, "dup-b\n", { mode: 0o600 })
  assert.equal((await probe(targetKey)).error, "session_limited")

  // Grow Set(2) -> Set(3) via dirty proj-c and dirty proj-a with an unrelated file (unchanged files stay intact).
  writeFileSync(fileC, "dup-c\n", { mode: 0o600 })
  writeFileSync(join(projA, `${randomUUID()}.jsonl`), "extra\n", { mode: 0o600 })
  assert.equal((await probe(targetKey)).error, "session_limited")
  assert.equal((await probe(stableKey)).transcript, join(projA, `${stableIds[0]}.jsonl`))

  // Demote Set(3) -> Set(2): still duplicate.
  rmSync(fileC)
  assert.equal((await probe(targetKey)).error, "session_limited")

  // Demote Set(2) -> string: unique again!
  rmSync(fileB)
  assert.equal((await probe(targetKey)).transcript, fileA)

  // Removing entire proj-a clears all its entries cleanly.
  rmSync(projA, { recursive: true, force: true })
  assert.equal((await probe(targetKey)).error, "session_limited")
  assert.equal((await probe(stableKey)).error, "session_limited")

  // Direct sessionId probe exits early on duplicate across 200 folders.
  const dupId = randomUUID()
  const dupKey = hash("session", dupId)
  selectClaude(dir, router, { event: "started", registration: alphaReg, key: dupKey, directory: hash("cwd:all", "/tmp/d") })
  for (let i = 0; i < 200; i++) {
    const folder = join(alphaProjects, `early-${String(i).padStart(3, "0")}`)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (i === 0 || i === 1) writeFileSync(join(folder, `${dupId}.jsonl`), "dup\n", { mode: 0o600 })
  }
  const lstatMock = t.mock.method(fsp, "lstat")
  const dupProbe = await selectClaudeAsync(dir, router, {
    key: dupKey,
    sessionId: dupId,
    resume: true,
    handoff: true,
    probe: true,
  })
  assert.equal(dupProbe.error, "session_limited")
  assert.ok(lstatMock.mock.callCount() < 100, `expected duplicate early-exit (<100 lstats), got ${lstatMock.mock.callCount()}`)
})

test("planSelection batches model cooldowns and fallback rules accurately for subagentFallback", async t => {
  const { dir, root } = claudeFixture(t, ["alpha", "beta"])
  const router = new Router()
  const renews = Date.now() + 3600_000
  const checked = Date.now() - 1000
  for (const name of ["alpha", "beta"]) {
    const home = join(root, name)
    writeFileSync(join(home, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-opus-5-5" } }), { mode: 0o600 })
    writeFileSync(join(home, "everyplace-quota.json"), JSON.stringify({
      checked,
      week: { left: 80, renews },
      models: { opus: { left: 10, renews }, sonnet: { left: 80, renews }, haiku: { left: 90, renews } },
    }), { mode: 0o600 })
  }
  writeFileSync(join(dir, "claude-fallback.json"), JSON.stringify([
    { from: "opus", to: "sonnet", appliesTo: "all", remainingPercent: 20 },
  ]), { mode: 0o600 })
  const profiles = claudeProfiles(dir)
  const alphaReg = profiles.find(p => p.name === "alpha")!.registration
  selectClaude(dir, router, { event: "limited", registration: alphaReg, model: "claude-sonnet-5-5" })

  const picked = selectClaude(dir, router, { model: "claude-opus-5-5", client: "sdk" })
  assert.equal(picked.name, "beta")
  assert.equal(picked.fallbackModel, "claude-sonnet-5-5")
  assert.equal(picked.subagentModel, "claude-sonnet-5-5")

  // If sonnet is also cooled down on beta, rule target is unavailable while opus still has 10% -> keeps configured (undefined).
  const betaReg = profiles.find(p => p.name === "beta")!.registration
  selectClaude(dir, router, { event: "limited", registration: betaReg, model: "claude-sonnet-5-5" })
  assert.equal(selectClaude(dir, router, { model: "claude-haiku-5-5", client: "sdk" }).subagentModel, undefined)

  // Once opus is cooled down too, subagentFallback falls back to the main usable model (haiku).
  selectClaude(dir, router, { event: "limited", registration: alphaReg, model: "claude-opus-5-5" })
  selectClaude(dir, router, { event: "limited", registration: betaReg, model: "claude-opus-5-5" })
  const haikuPicked = selectClaude(dir, router, { model: "claude-haiku-5-5", client: "sdk" })
  assert.equal(haikuPicked.subagentModel, "claude-haiku-5-5")
})

test("a full disk during sign-in leaves no half of the account settings for the next try to keep", t => {
  const dir = mkdtempSync(join(tmpdir(), "claude-login-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pool = join(dir, "pool")
  const bin = join(dir, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "claude"), "#!/bin/sh\n", { mode: 0o700 })
  t.mock.method(console, "log", () => {})
  const terminal = [process.stdin.isTTY, process.stdout.isTTY]
  process.stdin.isTTY = process.stdout.isTTY = true
  t.after(() => { [process.stdin.isTTY, process.stdout.isTTY] = terminal })
  const login = () => claudeCommand(["login", "claude", "work"], pool, { HOME: dir, PATH: bin })
  const write = fs.writeFileSync
  const failure = t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string, options?: fs.WriteFileOptions) => {
    write(file, data.slice(0, 10), options)
    throw Object.assign(new Error("Disk full"), { code: "ENOSPC" })
  })
  syncBuiltinESMExports()
  t.after(() => {
    failure.mock.restore()
    syncBuiltinESMExports()
  })
  assert.throws(login, { code: "ENOSPC" })
  failure.mock.restore()
  syncBuiltinESMExports()
  assert.equal(login(), 0)
  assert.equal(JSON.parse(readFileSync(join(pool, "claude", "work", "settings.json"), "utf8")).forceLoginMethod, "claudeai")
})
