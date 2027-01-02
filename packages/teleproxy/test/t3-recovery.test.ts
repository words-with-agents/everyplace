import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { failuresQuery } from "../src/t3-recovery.ts"

const model = "gpt-6.3-astra"
const command = fileURLToPath(new URL("../src/t3-recovery" + extname(import.meta.filename), import.meta.url))

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "t3-recovery-"))
  mkdirSync(join(home, "userdata"))
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"))
  t.after(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads(thread_id, active_provider_thread_id, archived_at, deleted_at, updated_at, payload_json);
    CREATE TABLE orchestration_v2_projection_provider_threads(thread_id, provider_thread_id, payload_json);
    CREATE TABLE orchestration_v2_projection_runs(thread_id, run_id, provider_thread_id, ordinal, status, requested_at, completed_at, payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items(thread_id, run_id, provider_thread_id, type, status, payload_json);
  `)
  const failedAt = new Date(Date.now() - 30000).toISOString()
  const resetAt = new Date(Date.now() + 3600000).toISOString()
  function add(id: string, snooze = true, state = {}, live = {}, instanceId = "codex", model = "gpt-6.3-astra", code = "usageLimitExceeded") {
    const runId = id + "-failed"
    const modelSelection = { instanceId, model, options: [{ id: "reasoningEffort", value: "xhigh" }] }
    const limitRecovery = snooze ? { runId, autoResume: true, snooze, resetAt } : null
    const snoozedUntil = snooze ? resetAt : null
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, NULL, NULL, '2099', ?)").run(id, id,
      JSON.stringify({ modelSelection, snoozedUntil, limitRecovery, lineage: { parentThreadId: null }, ...state }))
    db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)").run(id, id,
      JSON.stringify({ nativeThreadRef: { nativeId: "session-" + id } }))
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 1, 'failed', ?, ?, ?)")
      .run(id, runId, id, failedAt, failedAt, JSON.stringify({ modelSelection }))
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 'error', 'failed', ?)").run(id, runId, id,
      JSON.stringify({ failure: { class: "usage_limit", code } }))
    writeFileSync(join(home, id), JSON.stringify({ thread: {
      threadId: id, latestRunId: runId, providerInstanceId: instanceId, model, status: "failed", archived: false,
      activeRunId: null, settled: false, parentThreadId: null, pendingRequestCount: 0, snoozed: snooze, snoozedUntil, ...live,
    } }))
  }
  function stub(name: string, script: string) {
    writeFileSync(join(home, name), "#!/bin/sh\nset -eu\ncd \"$T3CODE_HOME\"\n" + script, { mode: 0o700 })
  }
  stub("t3", `
    case "$1 $2" in
      "thread show") cat "$8" ;;
      "thread send") echo "$5" >> sent; exit "$SEND_STATUS" ;;
      *) exit 2 ;;
    esac`)
  const helper = 'cat >> requests; if [ -e moved ]; then echo "{}" > race; fi; echo "$REPLY"'
  stub("teleproxy-pilot", 'echo "$1 $TELEPROXY_POOL_DIR" >> commands\n' + helper)
  stub("ssh", 'echo "$@" >> ssh.log\n' + helper)
  const run = (extra = {}) => promisify(execFile)(process.execPath, [command], { env: {
    PATH: home + ":/usr/bin:/bin", T3CODE_HOME: home, TELEPROXY_POOL_DIR: home, SEND_STATUS: "0", REPLY: '{"ready":true}', ...extra,
  } })
  function lines(name = "sent") {
    const path = join(home, name)
    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []
  }
  return { db, failedAt, add, run, lines, home, stub }
}

test("recover each stopped Astra thread once across simultaneous processes, restarts and a second host", async t => {
  const local = fixture(t)
  const ids = Array.from({ length: 16 }, (_, i) => "sleep-" + i)
  for (const id of ids) local.add(id)
  for (const id of ["active", "busy"]) local.add(id, true, {}, { status: "running" })
  await Promise.all([local.run(), local.run()])
  assert.ok(local.lines().length <= 6)
  for (let i = 0; i < 6; i++) await local.run()
  assert.deepEqual(local.lines().sort(), ids.sort())
  const remote = fixture(t)
  remote.add("remote", false)
  remote.db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('remote', 'older-queue', NULL, 2, 'queued', '2020', NULL, '{}')")
  await remote.run({ TELEPROXY_T3_SSH: "primary" })
  assert.deepEqual(remote.lines(), ["remote"])
  assert.match(remote.lines("ssh.log")[0], /primary/)
  assert.deepEqual(JSON.parse(remote.lines("requests")[0]), { sessionId: "session-remote", failedAt: remote.failedAt, model })
})

test("ask for Claude threads by their own command, and only on the computer with the profiles", async t => {
  const { add, run, lines } = fixture(t)
  add("claude", false, {}, {}, "claudeAgent", "claude-fable-5-2", "api_error_429")
  add("other-code", false, {}, {}, "claudeAgent", "claude-fable-5-2")
  await run({ TELEPROXY_T3_SSH: "primary" })
  assert.deepEqual(lines(), [])
  add("codex", false)
  await run({ TELEPROXY_POOL_DIR: "/codex", TELEPROXY_CLAUDE_POOL_DIR: "/claude" })
  assert.deepEqual(lines("commands").sort(), ["recover-claude /claude", "recover-codex /codex"])
  assert.deepEqual(lines().sort(), ["claude", "codex"])
})

test("leave manual snoozes, stops, approvals, children, stale runs and other errors alone", async t => {
  const { add, run, db, lines } = fixture(t)
  add("manual", true, { snoozedUntil: "2099" })
  add("disabled", false, { limitRecovery: { runId: "disabled-failed", autoResume: false } })
  add("child", true, { lineage: { parentThreadId: "parent" } })
  add("approval", true, {}, { pendingRequestCount: 1 })
  add("archived", true, {}, { archived: true })
  add("settled", true, {}, { settled: true })
  add("new", true, {}, { latestRunId: "another" })
  for (const id of ["stopped", "queued", "other", "old"]) add(id)
  db.exec(`
    INSERT INTO orchestration_v2_projection_turn_items VALUES ('stopped', 'stopped-failed', NULL, 'run_interrupt_request', 'completed', '{}');
    INSERT INTO orchestration_v2_projection_runs VALUES ('queued', 'new', NULL, 2, 'queued', '2099', NULL, '{}');
    UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"failure":{"class":"auth"}}' WHERE thread_id = 'other';
    UPDATE orchestration_v2_projection_runs SET completed_at = '2020' WHERE thread_id = 'old';
  `)
  await run()
  assert.deepEqual(lines("requests"), [])
  assert.deepEqual(lines(), [])
})

test("require capacity, recheck after the handoff and never retry an ambiguous send", async t => {
  const { add, run, home, lines } = fixture(t)
  add("race")
  add("lost")
  await run({ REPLY: '{"ready":false}' })
  assert.deepEqual(lines(), [])
  writeFileSync(join(home, "moved"), "")
  await run({ SEND_STATUS: "1" })
  await run()
  assert.deepEqual(lines(), ["lost"])
})

test("short-circuit on SQLite state change before spawning the second t3 thread show", async t => {
  const { add, run, home, lines } = fixture(t)
  add("stale")
  writeFileSync(join(home, "t3"), `#!/bin/sh
set -eu
cd "$T3CODE_HOME"
case "$1 $2" in
  "thread show") echo "$8" >> shows.log; cat "$8" ;;
  "thread send") echo "$5" >> sent; exit "$SEND_STATUS" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 })
  writeFileSync(join(home, "teleproxy-pilot"), `#!${process.execPath}
const { DatabaseSync } = require("node:sqlite")
const { join } = require("node:path")
const db = new DatabaseSync(join(process.env.T3CODE_HOME, "userdata", "statev2.sqlite"))
db.exec("UPDATE orchestration_v2_projection_threads SET archived_at = '2099' WHERE thread_id = 'stale'")
db.close()
console.log(JSON.stringify({ ready: true }))
`, { mode: 0o700 })
  await run()
  assert.deepEqual(lines(), [])
  assert.deepEqual(lines("shows.log"), ["stale"])
})

test("skip the claim if auto-resume is withdrawn during the second thread show", async t => {
  const { add, run, lines, stub, home } = fixture(t)
  add("withdrawn")
  stub("teleproxy-pilot", 'echo "$REPLY"')
  stub("t3", `
    if [ "$2" = send ]; then echo "$5" >> sent; exit 0; fi
    if [ -e shown ]; then
      "${process.execPath}" <<'JS'
const { DatabaseSync } = require("node:sqlite")
const db = new DatabaseSync("userdata/statev2.sqlite")
db.exec("UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.limitRecovery.autoResume', json('false'))")
db.close()
JS
    fi
    echo "$8" >> shown
    cat "$8"`)
  await run()
  assert.deepEqual(lines("shown"), ["withdrawn", "withdrawn"])
  assert.deepEqual(lines(), [])
  const claims = new DatabaseSync(join(home, "everyplace-recovery.sqlite"), { readOnly: true })
  t.after(() => claims.close())
  assert.deepEqual(claims.prepare("SELECT thread FROM attempts").all(), [])
})

test("idle tick with zero failures skips opening or touching everyplace-recovery.sqlite", async t => {
  const { add, run, db, home, lines } = fixture(t)
  const claimsFile = join(home, "everyplace-recovery.sqlite")

  // 1. Empty statev2.sqlite -> returns { attempts: 0, sent: 0 } and never creates the claims DB.
  const empty = await run()
  assert.deepEqual(JSON.parse(empty.stdout), { attempts: 0, sent: 0 })
  assert.equal(existsSync(claimsFile), false)

  // 2. Non-matching rows (archived, old, auth error) -> still does not create the claims DB.
  add("old-only")
  db.exec("UPDATE orchestration_v2_projection_runs SET completed_at = '2020' WHERE thread_id = 'old-only'")
  const nonMatching = await run()
  assert.deepEqual(JSON.parse(nonMatching.stdout), { attempts: 0, sent: 0 })
  assert.equal(existsSync(claimsFile), false)

  // 3. A real matching failure opens, claims, sends, and closes cleanly.
  add("wake-me")
  const recovered = await run()
  assert.deepEqual(JSON.parse(recovered.stdout), { attempts: 1, sent: 1 })
  assert.equal(existsSync(claimsFile), true)
  assert.deepEqual(lines(), ["wake-me"])

  // 4. Subsequent idle tick leaves existing everyplace-recovery.sqlite completely untouched.
  db.exec("DELETE FROM orchestration_v2_projection_runs")
  const before = statSync(claimsFile, { bigint: true })
  const idleAfter = await run()
  assert.deepEqual(JSON.parse(idleAfter.stdout), { attempts: 0, sent: 0 })
  const after = statSync(claimsFile, { bigint: true })
  assert.equal(after.mtimeNs, before.mtimeNs)
  assert.equal(after.size, before.size)
})

test("failuresQuery uses project_updated_idx skip-scan on un-analyzed statev2.sqlite and falls back cleanly on unindexed schema", async t => {
  const home = mkdtempSync(join(tmpdir(), "t3-recovery-plan-"))
  mkdirSync(join(home, "userdata"))
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"))
  t.after(() => {
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, active_provider_thread_id TEXT,
      archived_at TEXT, deleted_at TEXT, updated_at TEXT, payload_json TEXT
    );
    CREATE INDEX orchestration_v2_projection_threads_project_updated_idx
      ON orchestration_v2_projection_threads(project_id, updated_at);
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, provider_thread_id TEXT,
      ordinal INTEGER, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT
    );
    CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx
      ON orchestration_v2_projection_runs(thread_id, ordinal);
    CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT, run_id TEXT, provider_thread_id TEXT, type TEXT, status TEXT, payload_json TEXT
    );
    CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
      ON orchestration_v2_projection_turn_items(thread_id, run_id);
  `)

  const now = Date.now()
  const since = new Date(now - 15 * 60_000).toISOString()
  const until = new Date(now - 10_000).toISOString()
  const recentAt = new Date(now - 60_000).toISOString()
  const oldAt = new Date(now - 3 * 3_600_000).toISOString()

  const insThread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)")
  const insProv = db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)")
  const insRun = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  const insItem = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)")

  const seed = (id: string, projectId: string | null, at: string, instanceId: string, modelName: string, code: string, extra?: { archived?: string | null, deleted?: string | null, stopped?: boolean, queuedLater?: boolean }) => {
    const modelSelection = { instanceId, model: modelName }
    insThread.run(id, projectId, `p-${id}`, extra?.archived ?? null, extra?.deleted ?? null, at,
      JSON.stringify({ modelSelection, snoozedUntil: null, limitRecovery: null, lineage: { parentThreadId: null } }))
    insProv.run(`p-${id}`, id, JSON.stringify({ nativeThreadRef: { nativeId: `s-${id}` } }))
    insRun.run(`r-${id}`, id, `p-${id}`, 1, "failed", at, at, JSON.stringify({ modelSelection }))
    insItem.run(id, `r-${id}`, `p-${id}`, "error", "failed", JSON.stringify({ failure: { class: "usage_limit", code } }))
    if (extra?.stopped) insItem.run(id, `r-${id}`, `p-${id}`, "run_interrupt_request", "completed", "{}")
    if (extra?.queuedLater) insRun.run(`r2-${id}`, id, `p-${id}`, 2, "queued", until, null, "{}")
  }

  db.exec("BEGIN")
  for (let i = 0; i < 200; i++) {
    seed(`old-${i}`, i % 10 === 0 ? null : `proj-${i % 5}`, oldAt, "codex", model, "usageLimitExceeded")
  }
  seed("hit-codex", "proj-1", recentAt, "codex", model, "usageLimitExceeded")
  seed("hit-claude", "proj-3", recentAt, "claudeAgent", "claude-fable-5-2", "api_error_429")
  seed("hit-null-proj", null, recentAt, "codex", model, "usageLimitExceeded")
  seed("skip-archived", "proj-2", recentAt, "codex", model, "usageLimitExceeded", { archived: recentAt })
  seed("skip-deleted", "proj-2", recentAt, "codex", model, "usageLimitExceeded", { deleted: recentAt })
  seed("skip-stopped", "proj-2", recentAt, "codex", model, "usageLimitExceeded", { stopped: true })
  seed("skip-queued", "proj-2", recentAt, "codex", model, "usageLimitExceeded", { queuedLater: true })
  db.exec("COMMIT")

  // Un-analyzed DB (no sqlite_stat1) must still seek via COVERING INDEX ..._project_updated_idx with 0 thread table scans.
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get(), undefined)
  const indexedSql = failuresQuery(db) + " ORDER BY r.completed_at, t.thread_id"
  const window = { 1: since, 2: until }
  const planLines = db.prepare("EXPLAIN QUERY PLAN " + indexedSql).all(window).map(row => String(row.detail))
  assert.ok(planLines.some(line => line.includes("COVERING INDEX orchestration_v2_projection_threads_project_updated_idx")), planLines.join(" | "))
  assert.ok(!planLines.some(line => /^SCAN (?:t|orchestration_v2_projection_threads)$/.test(line)), planLines.join(" | "))

  const indexedRows = db.prepare(indexedSql).all(window)
  assert.deepEqual(indexedRows.map(r => r.threadId).sort(), ["hit-claude", "hit-codex", "hit-null-proj"])

  // Drop the index to simulate an older schema and verify clean fallback with exact row parity.
  db.exec("DROP INDEX orchestration_v2_projection_threads_project_updated_idx")
  const fallbackSql = failuresQuery(db) + " ORDER BY r.completed_at, t.thread_id"
  assert.equal(fallbackSql.includes("WITH RECURSIVE project"), false)
  const fallbackRows = db.prepare(fallbackSql).all(window)
  assert.deepEqual(indexedRows, fallbackRows)
})
