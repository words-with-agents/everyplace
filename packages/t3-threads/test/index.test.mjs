import assert from "node:assert/strict"
import childProcess, { execFileSync } from "node:child_process"
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { hasT3, readLatestRuns, readT3, showThreadLater, t3Database, t3NativeIds, t3ProjectNames, t3ProjectNamesSnapshot, t3Projects, t3Threads, threadRuns } from "@everyplace/t3-threads"
import { parseThread, threadLink } from "@everyplace/t3-threads/links"
import { latestRunsQuery, NATIVE_IDS, RUN_FAILURES, RUN_STOPS, T3_THREADS } from "../src/queries.mjs"

test("scope and literal percent escapes survive a round trip", () => {
  for (const ref of [{ threadId: "mcp%3Aa" }, { environmentId: "work:1", threadId: "mcp:a/b%3A" }]) {
    assert.deepEqual(parseThread(threadLink(ref)), ref)
  }
  assert.deepEqual(parseThread("t3-thread://v2/env/mcp%3Aabc"), { environmentId: "env", threadId: "mcp:abc" })
  for (const id of ["t3:", "t3-thread://v2/env/%ff", "t3-thread://v2/env/%0A", "t3-thread://v2/%/id", "t3:--help", "t3-thread://v2/env/%2D-help"]) assert.equal(parseThread(id), null)
})

test("reads never create a missing T3 database", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  assert.throws(() => readT3(dir, "SELECT 1"), { code: "ERR_SQLITE_ERROR" })
  assert.equal(hasT3(dir), false)
})

test("project names omit every ambiguous title and keep the latest active thread order", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  mkdirSync(join(dir, "userdata"))
  const db = new DatabaseSync(t3Database(dir))
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (project_id TEXT, created_at TEXT, deleted_at TEXT);
    INSERT INTO projection_projects VALUES
      ('a', 'docs', NULL, NULL), ('b', 'Docs', NULL, NULL), ('c', 'docs', NULL, NULL),
      ('d', 'web', NULL, NULL), ('e', 'docs', NULL, NULL), ('f', 'Archive', NULL, NULL),
      ('g', 'web', '2026-01-01', NULL), ('h', 'Docs', NULL, '2026-01-01');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('a', '2026-01-05', NULL), ('b', '2026-01-04', '2026-01-05'), ('b', '2026-01-01', NULL),
      ('c', '2026-01-02', NULL), ('d', '2026-01-03', NULL), ('d', '2026-01-01', NULL)`)
  assert.deepEqual(t3ProjectNames(dir), ["web", "Docs", "Archive"])
  const previous = t3ProjectNamesSnapshot(dir)
  assert.equal(t3ProjectNamesSnapshot(dir, previous).names, previous.names)
  // The last inserted live row belongs to web, but deleting another thread changes the order.
  db.exec("UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-06' WHERE project_id = 'b'")
  assert.deepEqual(t3ProjectNamesSnapshot(dir, previous).names, ["web", "Archive", "Docs"])
})

test("polling retries a failed CLI lookup until the database can confirm a missing thread", async t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  const t3 = join(dir, "t3")
  writeFileSync(t3, "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  mkdirSync(join(dir, "userdata"))
  const db = new DatabaseSync(t3Database(dir))
  t.after(() => db.close())
  const poll = () => showThreadLater({ t3, dir, thread: "work" })
  assert.equal(await poll(), undefined)
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)")
  assert.equal(await poll(), null)
  db.exec("INSERT INTO orchestration_v2_projection_threads VALUES ('work', NULL)")
  assert.equal(await poll(), undefined)
})

test("threadRuns counts a thread's runs and says whether one is active", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  assert.equal(threadRuns(dir, "idle"), null)
  mkdirSync(join(dir, "userdata"))
  const db = new DatabaseSync(t3Database(dir))
  t.after(() => db.close())
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT)")
  assert.equal(threadRuns(dir, "idle"), null)
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('idle', NULL), ('new', NULL), ('active', NULL), ('deleted', '2026-12-16T10:00:00Z');
    INSERT INTO orchestration_v2_projection_runs VALUES ('i1', 'idle', 'completed'), ('i2', 'idle', 'failed'), ('i3', 'idle', 'cancelled'), ('d1', 'deleted', 'running'), ('a1', 'active', 'completed')`)
  assert.deepEqual(threadRuns(dir, "idle"), { exists: true, runs: 3, busy: false })
  assert.deepEqual(threadRuns(dir, "new"), { exists: true, runs: 0, busy: false })
  assert.deepEqual(threadRuns(dir, "deleted"), { exists: false, runs: 1, busy: true })
  assert.deepEqual(threadRuns(dir, "missing"), { exists: false, runs: 0, busy: false })
  for (const status of ["queued", "preparing", "starting", "running", "waiting"]) {
    db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES ('a2', 'active', ?)").run(status)
    assert.deepEqual(threadRuns(dir, "active"), { exists: true, runs: 2, busy: true }, status)
    db.exec("DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'a2'")
  }
})

test("threadRuns allows CLI fallback when stat fails", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "userdata"))
  symlinkSync(t3Database(dir), t3Database(dir))
  assert.equal(threadRuns(dir, "t1"), null)
})

test("threadRuns reuses a read-only handle without blocking WAL checkpoints and recovers from delete/recreate", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "userdata"))
  const file = t3Database(dir)
  let db = new DatabaseSync(file)
  const close = () => {
    try {
      db?.close()
    } catch {}
    db = null
  }
  t.after(close)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('t1', NULL);
    INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't1', 'running');
  `)
  assert.deepEqual(threadRuns(dir, "t1"), { exists: true, runs: 1, busy: true })
  db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'r1'")
  assert.deepEqual(threadRuns(dir, "t1"), { exists: true, runs: 1, busy: false })
  // Idle cached read-only handle must never block WAL checkpoints.
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0)
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('r2', 't1', 'running')")
  assert.deepEqual(threadRuns(dir, "t1"), { exists: true, runs: 2, busy: true })

  // Deleting and recreating the DB within the idle window replaces the cached handle cleanly.
  close()
  rmSync(file, { force: true })
  rmSync(`${file}-wal`, { force: true })
  rmSync(`${file}-shm`, { force: true })
  assert.equal(threadRuns(dir, "t1"), null)

  db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO orchestration_v2_projection_threads VALUES ('t1', NULL);
    INSERT INTO orchestration_v2_projection_runs VALUES ('r1', 't1', 'completed'), ('r2', 't1', 'completed'), ('r3', 't1', 'completed');
  `)
  assert.deepEqual(threadRuns(dir, "t1"), { exists: true, runs: 3, busy: false })
})

// The queries as they were before they used T3's indexes. The new ones must return the same rows in the same order.
const SCANNED_RUNS = `
  SELECT t.thread_id AS thread, t.title, t.archived_at AS archivedAt,
    json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
    json_extract(t.payload_json, '$.snoozedUntil') AS snoozedUntil,
    json_extract(t.payload_json, '$.limitRecovery') AS limitRecovery,
    r.run_id AS run, r.ordinal, r.status, r.completed_at AS completedAt,
    json_extract(r.payload_json, '$.startedAt') AS startedAt,
    COALESCE(r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.instanceId')) AS provider,
    json_extract(r.payload_json, '$.modelSelection.model') AS model
  FROM orchestration_v2_projection_threads t
  JOIN orchestration_v2_projection_runs r ON r.run_id =
    (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1)
  WHERE t.deleted_at IS NULL AND (t.updated_at >= ?`
const SCANNED_THREADS = `
  SELECT json_extract(p.payload_json, '$.nativeThreadRef.nativeId') AS native, p.thread_id AS threadId, t.title,
    p.provider_thread_id = (SELECT r.provider_thread_id FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS current
  FROM orchestration_v2_projection_provider_threads p
  JOIN orchestration_v2_projection_threads t ON t.thread_id = p.thread_id
  WHERE t.deleted_at IS NULL AND json_extract(p.payload_json, '$.nativeThreadRef.nativeId') IN (SELECT value FROM json_each(?))
  ORDER BY p.updated_at DESC`
const SCANNED_IDS = `SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS id
  FROM orchestration_v2_projection_provider_threads WHERE id IS NOT NULL`

// T3's indexes, as its migrations create them.
const T3_INDEXES = `
  CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at);
  CREATE INDEX orchestration_v2_projection_provider_threads_native_id_idx
    ON orchestration_v2_projection_provider_threads(
      driver,
      provider_instance_id,
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END,
      thread_id
    )
    WHERE (
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END
    ) IS NOT NULL`

function t3Fixture(t, indexed) {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  mkdirSync(join(dir, "userdata"))
  const db = new DatabaseSync(t3Database(dir))
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL,
      updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      provider_thread_id TEXT, status TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
    CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
    CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT,
      updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, run_id TEXT, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    ${indexed ? T3_INDEXES : ""}`)
  return { dir, db }
}

/** `count` threads over 7 projects, one every minute backwards from `NOW`, each with a provider session. */
const NOW = Date.parse("2026-06-01T12:00:00.000Z")
const at = minutes => new Date(NOW - minutes * 60_000).toISOString()
function fill(db, count) {
  const thread = db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?)")
  const run = db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  const provider = db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?)")
  db.exec("BEGIN")
  // Insert out of time order, so rowid order and time order differ.
  for (let n = 0; n < count; n++) {
    const i = (n * 7919) % count
    const id = "thread-" + i
    thread.run(id, i % 11 === 0 ? null : "project-" + i % 7, "title " + i, at(i), i % 5 === 0 ? at(i) : null, i % 13 === 0 ? at(i) : null,
      JSON.stringify({ lineage: i % 3 ? {} : { parentThreadId: "thread-" + (i + 1) }, snoozedUntil: i % 4 ? undefined : at(-60), limitRecovery: i % 6 ? undefined : { runId: `run-${i}-1`, resetAt: at(-5) } }))
    if (i % 17 === 0) continue // a thread that never ran
    for (let ordinal = 0; ordinal < 1 + i % 3; ordinal++) {
      run.run(`run-${i}-${ordinal}`, id, ordinal, `provider-${i}-${ordinal % 2}`, ["completed", "failed", "running"][(i + ordinal) % 3], ordinal ? null : at(i),
        JSON.stringify({ startedAt: at(i), modelSelection: { instanceId: "instance-" + i % 2, model: "model-" + i % 3 } }), i % 2 ? "codex" : null)
    }
    for (let session = 0; session < 1 + i % 2; session++) {
      provider.run(`provider-${i}-${session}`, id, at(i - session), JSON.stringify(i % 19 === 0 ? {} : { nativeThreadRef: { nativeId: "native-" + (i % 23 === 0 ? i - 1 : i) + "-" + session } }),
        i % 4 ? "driver-" + i % 2 : null, i % 3 ? "instance-" + i % 2 : null)
    }
  }
  db.exec("COMMIT")
}

const plan = (db, sql, ...params) => db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map(row => row.detail)
// "SCAN t" reads the whole table. "SCAN p USING COVERING INDEX" and "SEARCH t USING INDEX" do not.
const tableScans = details => details.filter(detail => /^SCAN (?:[tpr]|orchestration\w+)$/.test(detail))

for (const indexed of [true, false]) {
  test(`latest runs match the scan ${indexed ? "through T3's project index" : "on a T3 without that index"}`, (t) => {
    const { dir, db } = t3Fixture(t, indexed)
    fill(db, 600)
    db.exec(`INSERT INTO orchestration_v2_projection_turn_items VALUES ('thread-1', 'run-1-1', 'error', 'failed', 'now', '{"failure":{"class":"usage_limit"}}'),
      ('thread-2', 'run-2-2', 'run_interrupt_request', 'done', 'now', '{}')`)
    const since = at(40)
    const recent = db.prepare("SELECT count(*) AS n FROM orchestration_v2_projection_threads WHERE updated_at >= ?").get(since).n
    assert.equal(recent, 41)
    // Old, deleted, never run, unknown, without a project, already inside the window and named twice.
    const tracked = ["thread-500", "thread-599", "thread-13", "thread-585", "thread-17", "thread-510", "nowhere", "thread-11", "thread-550", "thread-3", "thread-500"]
    for (const ids of [[], tracked]) {
      const marks = ids.map(() => "?").join(",")
      const scanned = db.prepare(SCANNED_RUNS + (ids.length ? ` OR t.thread_id IN (${marks})` : "") + ")").all(since, ...ids)
      const found = readLatestRuns(dir, since, ids)
      // With nothing tracked, only the runs that died come back.
      const expected = ids.length ? scanned : scanned.filter(row => ["failed", "interrupted", "cancelled"].includes(row.status))
      assert.ok(expected.length > 0 && (ids.length > 0 || expected.length < scanned.length))
      assert.deepEqual(found.map(({ failure: _failure, stopped: _stopped, ...row }) => ({ ...row, limitRecovery: row.limitRecovery && JSON.stringify(row.limitRecovery) })),
        expected.map(row => ({ ...row, limitRecovery: row.limitRecovery && JSON.stringify(JSON.parse(row.limitRecovery)) })))
      assert.equal(new Set(found.map(row => row.thread)).size, found.length)
      assert.equal(tableScans(plan(db, latestRunsQuery(db, ids), since, ...ids)).length, indexed ? 0 : 1)
    }
    const found = readLatestRuns(dir, since, tracked)
    assert.ok(found.length > 30 && ["thread-500", "thread-599", "thread-550"].every(id => found.some(row => row.thread === id)))
    assert.ok(!found.some(row => ["thread-13", "thread-585", "thread-17", "thread-510"].includes(row.thread)))
    assert.deepEqual(found.find(row => row.thread === "thread-1").failure, { class: "usage_limit" })
    assert.equal(found.find(row => row.thread === "thread-2").stopped, true)
    // A broken payload outside the window is never read, by either query.
    db.exec("UPDATE orchestration_v2_projection_threads SET payload_json = '{broken' WHERE thread_id = 'thread-400'")
    assert.equal(readLatestRuns(dir, since, tracked).length, found.length)
  })

  test(`provider sessions match the scan ${indexed ? "through T3's native id index" : "on a T3 without that index"}`, (t) => {
    const { dir, db } = t3Fixture(t, indexed)
    fill(db, 600)
    const all = db.prepare(SCANNED_IDS).all().map(row => row.id)
    assert.deepEqual(t3NativeIds(dir).toSorted(), all.toSorted())
    // Known ids, ones of deleted threads, one two threads share, unknown ones and a repeat.
    const ids = [...all.filter((_, i) => i % 3 === 0), "native-13-0", "native-22-0", "nowhere", all[0]]
    const scanned = db.prepare(SCANNED_THREADS).all(JSON.stringify(ids))
    assert.ok(scanned.length > 150 && scanned.some(row => row.current === 1) && scanned.some(row => row.current === 0))
    assert.deepEqual(db.prepare(T3_THREADS).all(JSON.stringify(ids)), scanned)
    const first = new Map()
    for (const row of scanned.toReversed()) first.set(row.native, { environmentId: undefined, threadId: row.threadId, title: row.title, current: row.current === 1 })
    assert.deepEqual([...t3Threads(dir, ids)].toSorted(), [...first].toSorted())
    assert.equal(t3Threads(dir, ["native-22-0"]).get("native-22-0").threadId, "thread-22")
    for (const sql of [T3_THREADS, NATIVE_IDS])
      assert.equal(tableScans(plan(db, sql, ...(sql === T3_THREADS ? ["[]"] : []))).length, indexed ? 0 : 1)
    // T3 skips a payload that is not JSON when it builds its index, and so do these reads.
    db.exec("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('broken', 'thread-1', 'now', '{broken', 'driver-1', NULL)")
    assert.deepEqual(db.prepare(T3_THREADS).all(JSON.stringify(ids)), scanned)
    assert.deepEqual(t3NativeIds(dir).toSorted(), all.toSorted())
  })
}

test("latest run failures and stops use T3's covering turn-item indexes in batched queries", t => {
  const dir = mkdtempSync(join(tmpdir(), "t3-threads-"))
  t.after(() => rmSync(dir, { recursive: true }))
  mkdirSync(join(dir, "userdata"))
  const db = new DatabaseSync(t3Database(dir))
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL,
      updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      provider_thread_id TEXT, status TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL, provider_instance_id TEXT);
    CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
    CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT,
      node_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx ON orchestration_v2_projection_turn_items(thread_id, type, status);
    CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
      ON orchestration_v2_projection_turn_items(thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC)
      WHERE type = 'error' AND status = 'failed';
    CREATE INDEX orchestration_v2_projection_turn_items_stop_request_idx
      ON orchestration_v2_projection_turn_items(thread_id, run_id)
      WHERE type = 'run_interrupt_request';
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('t1', 'p1', 'One', '2026-06-01T12:00:00Z', NULL, NULL, '{}'),
      ('t2', 'p1', 'Two', '2026-06-01T12:00:00Z', NULL, NULL, '{}'),
      ('t3', 'p1', 'Three', '2026-06-01T12:00:00Z', NULL, NULL, '{}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('r1', 't1', 2, NULL, 'failed', '2026-06-01T12:00:00Z', '{}', 'codex'),
      ('r2', 't2', 1, NULL, 'interrupted', '2026-06-01T12:00:00Z', '{}', 'codex'),
      ('r3', 't3', 2, NULL, 'completed', '2026-06-01T12:00:00Z', '{}', 'codex');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('e-old-run', 't3', 'r3-old', 'n', 0, 'error', 'failed', '2026-06-01T11:00:00Z', '{"failure":{"class":"old"}}'),
      ('e-early', 't1', 'r1', 'n', 1, 'error', 'failed', '2026-06-01T11:59:00Z', '{"failure":{"class":"early"}}'),
      ('e-latest', 't1', 'r1', 'n', 2, 'error', 'failed', '2026-06-01T12:00:00Z', '{"failure":{"class":"provider_error","code":"api_error_503"}}'),
      ('s-1', 't2', 'r2', 'n', 1, 'run_interrupt_request', 'completed', '2026-06-01T12:00:00Z', '{}');
  `)
  const failPlan = plan(db, RUN_FAILURES, '[["t1","r1"]]')
  const stopPlan = plan(db, RUN_STOPS, '[["t2","r2"]]')
  assert.ok(failPlan.some(d => d.includes("COVERING INDEX orchestration_v2_projection_turn_items_failed_error_idx")), failPlan.join(" | "))
  assert.ok(stopPlan.some(d => d.includes("COVERING INDEX orchestration_v2_projection_turn_items_stop_request_idx")), stopPlan.join(" | "))

  const rows = readLatestRuns(dir, "2026-06-01T11:00:00Z", ["t3"])
  assert.deepEqual(rows.find(r => r.thread === "t1").failure, { class: "provider_error", code: "api_error_503" })
  assert.equal(rows.find(r => r.thread === "t1").stopped, false)
  assert.equal(rows.find(r => r.thread === "t2").stopped, true)
  assert.equal(rows.find(r => r.thread === "t3").failure, null)
})

test("t3Projects reads origin remotes directly from git config with zero spawns and falls back on includes", t => {
  const root = mkdtempSync(join(tmpdir(), "t3-projects-git-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const globalConfig = join(root, "global-config")
  writeFileSync(globalConfig, "")
  for (const [key, value] of Object.entries({
    GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "", GIT_CONFIG_PARAMETERS: "",
  })) {
    const previous = process.env[key]
    if (value) process.env[key] = value
    else delete process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const t3Dir = join(root, "t3")
  mkdirSync(join(t3Dir, "userdata"), { recursive: true })
  const db = new DatabaseSync(t3Database(t3Dir))
  t.after(() => db.close())
  db.exec("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)")

  const initGitDirs = gitDir => {
    for (const sub of ["objects", "refs"]) mkdirSync(join(gitDir, sub), { recursive: true })
  }

  // Standard repo with quoted URL, case-insensitive section header, comments, and case-sensitive non-origin section.
  const standard = join(root, "standard")
  initGitDirs(join(standard, ".git"))
  writeFileSync(join(standard, ".git/HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(standard, ".git/config"), [
    "[remote \"Origin\"]",
    "\turl = https://github.com/wrong/case.git",
    "[REMOTE \"origin\"] # header comment",
    "\tURL = \"https://github.com/acme/standard.git\" ; trailing comment",
    "\turl = https://github.com/acme/second.git",
  ].join("\n") + "\n")

  // Linked worktree (gitdir: + commondir) with extensions.worktreeConfig.
  const mainRepo = join(root, "main-repo")
  const wtAdmin = join(mainRepo, ".git/worktrees/wt-1")
  const wtDir = join(root, "wt-1")
  const wtOverrideAdmin = join(mainRepo, ".git/worktrees/wt-2")
  const wtOverrideDir = join(root, "wt-2")
  initGitDirs(join(mainRepo, ".git"))
  mkdirSync(wtAdmin, { recursive: true })
  mkdirSync(wtDir, { recursive: true })
  mkdirSync(wtOverrideAdmin, { recursive: true })
  mkdirSync(wtOverrideDir, { recursive: true })
  writeFileSync(join(mainRepo, ".git/HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(mainRepo, ".git/config"), "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n[remote \"origin\"]\n\turl = git@github.com:acme/worktree.git\n")
  writeFileSync(join(wtDir, ".git"), `gitdir: ${wtAdmin}\n`)
  writeFileSync(join(wtAdmin, "HEAD"), "ref: refs/heads/wt-1\n")
  writeFileSync(join(wtAdmin, "commondir"), "../..\n")
  writeFileSync(join(wtOverrideDir, ".git"), `gitdir: ${wtOverrideAdmin}\n`)
  writeFileSync(join(wtOverrideAdmin, "HEAD"), "ref: refs/heads/wt-2\n")
  writeFileSync(join(wtOverrideAdmin, "commondir"), "../..\n")
  writeFileSync(join(wtOverrideAdmin, "config.worktree"), "[remote \"origin\"]\n\turl = https://github.com/acme/wt-only.git\n")

  // Worktree whose common config has no origin, supplied only by config.worktree.
  const wtNoCommon = join(root, "wt-nocommon-main")
  const wtNoCommonAdmin = join(wtNoCommon, ".git/worktrees/wt-a")
  const wtNoCommonDir = join(root, "wt-nocommon")
  initGitDirs(join(wtNoCommon, ".git"))
  mkdirSync(wtNoCommonAdmin, { recursive: true })
  mkdirSync(wtNoCommonDir, { recursive: true })
  writeFileSync(join(wtNoCommon, ".git/HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(wtNoCommon, ".git/config"), "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n")
  writeFileSync(join(wtNoCommonDir, ".git"), `gitdir: ${wtNoCommonAdmin}\n`)
  writeFileSync(join(wtNoCommonAdmin, "HEAD"), "ref: refs/heads/wt-a\n")
  writeFileSync(join(wtNoCommonAdmin, "commondir"), "../..\n")
  writeFileSync(join(wtNoCommonAdmin, "config.worktree"), "[remote \"origin\"]\n\turl = https://github.com/acme/wt-config-only.git\n")

  // Bare repo.
  const bare = join(root, "bare.git")
  initGitDirs(bare)
  writeFileSync(join(bare, "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(bare, "config"), "[core]\n\tbare = true\n[remote \"origin\"]\n\turl = https://github.com/acme/bare-repo.git/\n")

  // Repo with no origin, and non-git directory.
  const noOrigin = join(root, "no-origin")
  initGitDirs(join(noOrigin, ".git"))
  writeFileSync(join(noOrigin, ".git/HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(noOrigin, ".git/config"), "[core]\n\tbare = false\n")
  const nonGit = join(root, "non-git")
  mkdirSync(nonGit, { recursive: true })

  // Verify parity against real `git remote get-url origin` on standard, worktrees, and bare repo.
  const realGitUrl = dir => {
    try {
      return execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
    } catch {
      return undefined
    }
  }
  assert.equal(realGitUrl(standard), "https://github.com/acme/standard.git")
  assert.equal(realGitUrl(wtDir), "git@github.com:acme/worktree.git")
  assert.equal(realGitUrl(wtOverrideDir), "git@github.com:acme/worktree.git")
  assert.equal(realGitUrl(wtNoCommonDir), "https://github.com/acme/wt-config-only.git")
  assert.equal(realGitUrl(bare), "https://github.com/acme/bare-repo.git/")
  assert.equal(realGitUrl(noOrigin), undefined)
  assert.equal(realGitUrl(nonGit), undefined)

  const ins = db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL, NULL)")
  ins.run("p-std", "std", standard)
  ins.run("p-wt", "wt", wtDir)
  ins.run("p-wt-ovr", "wt-ovr", wtOverrideDir)
  ins.run("p-wt-only", "wt-only", wtNoCommonDir)
  ins.run("p-bare", "bare", bare)
  ins.run("p-noorigin", "noorigin", noOrigin)
  ins.run("p-nongit", "nongit", nonGit)
  ins.run("p-missing", "missing", join(root, "does-not-exist"))

  // Verify ZERO git spawns for standard, worktree, bare, missing-origin, and non-git directories.
  const origSpawn = childProcess.spawnSync
  let spawns = 0
  const spy = t.mock.method(childProcess, "spawnSync", (...args) => {
    spawns++
    return origSpawn(...args)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(t3Projects(t3Dir, "acme/standard"), ["p-std"])
    assert.deepEqual(t3Projects(t3Dir, "acme/worktree").toSorted(), ["p-wt", "p-wt-ovr"])
    assert.deepEqual(t3Projects(t3Dir, "acme/wt-config-only"), ["p-wt-only"])
    assert.deepEqual(t3Projects(t3Dir, "acme/bare-repo"), ["p-bare"])
    assert.deepEqual(t3Projects(t3Dir, "wrong/case"), [])
    assert.deepEqual(t3Projects(t3Dir, "acme/nonexistent"), [])
    assert.equal(spawns, 0, `expected 0 git spawns, got ${spawns}`)

    // Repo with [include], [includeIf], or [url] rewrite triggers safe fallback to git.
    const incRepo = join(root, "with-include")
    const incFile = join(root, "extra.gitconfig")
    initGitDirs(join(incRepo, ".git"))
    writeFileSync(incFile, "[remote \"origin\"]\n\turl = https://github.com/acme/included.git\n")
    writeFileSync(join(incRepo, ".git/HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(incRepo, ".git/config"), `[include]\n\tpath = ${incFile}\n`)
    ins.run("p-inc", "inc", incRepo)
    assert.deepEqual(t3Projects(t3Dir, "acme/included"), ["p-inc"])
    assert.equal(spawns, 1, `expected 1 fallback git spawn for [include], got ${spawns}`)

    const urlRepo = join(root, "with-url-rewrite")
    initGitDirs(join(urlRepo, ".git"))
    writeFileSync(join(urlRepo, ".git/HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(urlRepo, ".git/config"), "[url \"https://github.com/acme/\"]\n\tinsteadOf = acme:\n[remote \"origin\"]\n\turl = acme:rewritten.git\n")
    ins.run("p-url", "url", urlRepo)
    assert.deepEqual(t3Projects(t3Dir, "acme/rewritten"), ["p-url"])
    assert.equal(spawns, 2, `expected only [include] to spawn git (local [url] runs in-process), got ${spawns}`)
    writeFileSync(globalConfig, '[url "https://github.com/acme/"]\n  insteadOf = shortcut:\n')
    writeFileSync(join(urlRepo, ".git/config"), '[remote "origin"]\n  url = shortcut:global.git\n')
    assert.deepEqual(t3Projects(t3Dir, "acme/global"), ["p-url"])
    assert.equal(spawns, 3, `expected only [include] to spawn git (global [url] runs in-process), got ${spawns}`)
  } finally {
    spy.mock.restore()
    syncBuiltinESMExports()
  }
})

test("t3Projects resolves gitconfig [url] insteadOf in-process with longest-prefix parity and targeted git fallback", t => {
  const root = mkdtempSync(join(tmpdir(), "t3-projects-url-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const globalConfig = join(root, "global-config")
  writeFileSync(globalConfig, "")
  for (const [key, value] of Object.entries({
    GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "", GIT_CONFIG_PARAMETERS: "",
  })) {
    const previous = process.env[key]
    if (value) process.env[key] = value
    else delete process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const t3Dir = join(root, "t3")
  mkdirSync(join(t3Dir, "userdata"), { recursive: true })
  const db = new DatabaseSync(t3Database(t3Dir))
  t.after(() => db.close())
  db.exec("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, archived_at TEXT, deleted_at TEXT)")
  const ins = db.prepare("INSERT INTO projection_projects VALUES (?, ?, ?, NULL, NULL)")

  const makeRepo = (name, configText) => {
    const dir = join(root, name)
    for (const sub of ["objects", "refs"]) mkdirSync(join(dir, ".git", sub), { recursive: true })
    writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/main\n")
    writeFileSync(join(dir, ".git/config"), configText)
    return dir
  }
  const realGitRepo = dir => {
    try {
      const url = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
      return /^(?:\w+:\/\/[^/]+\/|[^/]*:)(.+?)(?:\.git)?\/?$/.exec(url)?.[1]
    } catch {
      return undefined
    }
  }

  const ghRepo = makeRepo("gh-repo", '[remote "origin"]\n\turl = https://github.com/org/app.git\n')
  const acmeRepo = makeRepo("acme-repo", '[remote "origin"]\n\turl = https://github.com/acme/service.git\n')
  const nonGit = join(root, "plain-dir")
  mkdirSync(nonGit, { recursive: true })
  ins.run("p-gh", "gh", ghRepo)
  ins.run("p-acme", "acme", acmeRepo)
  ins.run("p-plain", "plain", nonGit)

  // A temporary directory can itself be inside a checkout. Isolate Git discovery.
  const originalStat = fs.statSync
  const statSpy = t.mock.method(fs, "statSync", (path, ...args) => {
    if (String(path).endsWith(".git") && !String(path).startsWith(root)) return undefined
    return originalStat(path, ...args)
  })

  const origSpawn = childProcess.spawnSync
  let spawns = 0
  const spy = t.mock.method(childProcess, "spawnSync", (...args) => {
    spawns++
    return origSpawn(...args)
  })
  syncBuiltinESMExports()
  try {
    // 1. Single [url] insteadOf rule + ignored pushInsteadOf: 0 spawns and exact parity with git.
    writeFileSync(globalConfig, [
      '[url "git@github.com:"]',
      "\tinsteadOf = https://github.com/",
      '[url "git@ignored-push:"]',
      "\tpushInsteadOf = https://github.com/",
    ].join("\n") + "\n")
    assert.equal(realGitRepo(ghRepo), "org/app")
    assert.equal(realGitRepo(acmeRepo), "acme/service")
    assert.deepEqual(t3Projects(t3Dir, "org/app"), ["p-gh"])
    assert.deepEqual(t3Projects(t3Dir, "acme/service"), ["p-acme"])
    assert.equal(spawns, 0, `expected 0 spawns for single insteadOf + pushInsteadOf, got ${spawns}`)

    // The main checkout can also supply a longer worktree-specific rewrite.
    const main = makeRepo("main", '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tworktreeConfig = true\n[remote "origin"]\n\turl = https://github.com/org/main.git\n')
    writeFileSync(join(main, ".git/config.worktree"), '[url "git@github.com:local/"]\n\tinsteadOf = https://github.com/org/\n')
    ins.run("p-main", "main", main)
    assert.equal(realGitRepo(main), "local/main")
    assert.deepEqual(t3Projects(t3Dir, "local/main"), ["p-main"])
    assert.deepEqual(t3Projects(t3Dir, "org/main"), [])
    assert.equal(spawns, 0)
    db.exec("DELETE FROM projection_projects WHERE project_id = 'p-main'")

    // 2. Multiple insteadOf prefixes choose the longest matching prefix (and do not recurse).
    writeFileSync(globalConfig, [
      '[url "git@github.com:rewritten-short/"]',
      "\tinsteadOf = https://github.com/org/",
      '[url "git@github.com:rewritten-long/"]',
      "\tinsteadOf = https://github.com/acme/",
      "\tinsteadOf = https://gitlab.com/other/",
      '[url "git@github.com:should-not-chain/"]',
      "\tinsteadOf = git@github.com:rewritten-short/",
    ].join("\n") + "\n")
    assert.equal(realGitRepo(ghRepo), "rewritten-short/app")
    assert.equal(realGitRepo(acmeRepo), "rewritten-long/service")
    assert.deepEqual(t3Projects(t3Dir, "rewritten-short/app"), ["p-gh"])
    assert.deepEqual(t3Projects(t3Dir, "rewritten-long/service"), ["p-acme"])
    assert.equal(spawns, 0, `expected 0 spawns for longest-prefix rewrite, got ${spawns}`)

    // 3. Equal-length tie beaten by a strictly longer prefix still resolves in-process with 0 spawns.
    writeFileSync(globalConfig, [
      '[url "git@tie-a:"]',
      "\tinsteadOf = https://github.com/",
      '[url "git@tie-b:"]',
      "\tinsteadOf = https://github.com/",
      '[url "git@github.com:winner/"]',
      "\tinsteadOf = https://github.com/acme/",
    ].join("\n") + "\n")
    assert.equal(realGitRepo(acmeRepo), "winner/service")
    assert.equal(realGitRepo(ghRepo), "org/app")
    // acmeRepo matches the longer prefix cleanly (0 spawns); ghRepo hits the equal-length tie -> 1 git fallback spawn.
    assert.deepEqual(t3Projects(t3Dir, "winner/service"), ["p-acme"])
    assert.equal(spawns, 1, `expected 1 fallback spawn for tied ghRepo only, got ${spawns}`)
    assert.deepEqual(t3Projects(t3Dir, "org/app"), ["p-gh"])
    assert.equal(spawns, 2, `expected 1 additional fallback spawn for tied ghRepo, got ${spawns}`)

    // 4. [include], [includeIf], [remote], and parse errors in global config cleanly fall back to git.
    const extraCfg = join(root, "extra.cfg")
    writeFileSync(extraCfg, '[url "git@github.com:from-inc/"]\n\tinsteadOf = https://github.com/acme/\n')
    writeFileSync(globalConfig, `[include]\n\tpath = ${extraCfg}\n`)
    spawns = 0
    assert.deepEqual(t3Projects(t3Dir, "from-inc/service"), ["p-acme"])
    assert.equal(spawns, 2, `expected 2 git spawns (non-git skipped) for [include], got ${spawns}`)

    writeFileSync(globalConfig, `[includeIf "gitdir:${root}/"]\n\tpath = ${extraCfg}\n`)
    spawns = 0
    assert.deepEqual(t3Projects(t3Dir, "from-inc/service"), ["p-acme"])
    assert.equal(spawns, 2, `expected 2 git spawns for [includeIf], got ${spawns}`)

    writeFileSync(globalConfig, '[remote "origin"]\n\turl = https://github.com/global-remote/repo.git\n')
    spawns = 0
    assert.equal(realGitRepo(ghRepo), "global-remote/repo")
    assert.deepEqual(t3Projects(t3Dir, "global-remote/repo").toSorted(), ["p-acme", "p-gh"])
    assert.equal(spawns, 2, `expected 2 git spawns for global [remote], got ${spawns}`)

    // 5. Env override (GIT_CONFIG_COUNT) triggers fallback cleanly and skips redundant .git/config read.
    writeFileSync(globalConfig, "")
    process.env.GIT_CONFIG_COUNT = "1"
    process.env.GIT_CONFIG_KEY_0 = "url.git@github.com:env-override/.insteadOf"
    process.env.GIT_CONFIG_VALUE_0 = "https://github.com/acme/"
    t.after(() => {
      delete process.env.GIT_CONFIG_COUNT
      delete process.env.GIT_CONFIG_KEY_0
      delete process.env.GIT_CONFIG_VALUE_0
    })
    spawns = 0
    const repoConfigReads = []
    const origReadFileSync = fs.readFileSync
    const readSpy = t.mock.method(fs, "readFileSync", (filePath, ...rest) => {
      if (String(filePath).endsWith(".git/config")) repoConfigReads.push(String(filePath))
      return origReadFileSync(filePath, ...rest)
    })
    syncBuiltinESMExports()
    try {
      assert.equal(realGitRepo(acmeRepo), "env-override/service")
      assert.deepEqual(t3Projects(t3Dir, "env-override/service"), ["p-acme"])
    } finally {
      readSpy.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(spawns, 2, `expected 2 git spawns for GIT_CONFIG_COUNT override, got ${spawns}`)
    assert.deepEqual(repoConfigReads, [], "forced git fallback must skip redundant .git/config reads")
  } finally {
    statSpy.mock.restore()
    spy.mock.restore()
    syncBuiltinESMExports()
  }
})
