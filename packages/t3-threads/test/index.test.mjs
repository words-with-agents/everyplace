import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { hasT3, readT3, showThreadLater, t3Database, t3ProjectNames, threadRuns } from "@everyplace/t3-threads"
import { parseThread, threadLink } from "@everyplace/t3-threads/links"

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
      ('d', 'web', NULL, NULL), ('e', 'docs', NULL, NULL), ('f', 'quiet', NULL, NULL),
      ('g', 'web', '2026-01-01', NULL), ('h', 'Docs', NULL, '2026-01-01');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('a', '2026-01-05', NULL), ('b', '2026-01-04', '2026-01-05'), ('b', '2026-01-01', NULL),
      ('c', '2026-01-02', NULL), ('d', '2026-01-03', NULL), ('d', '2026-01-01', NULL)`)
  assert.deepEqual(t3ProjectNames(dir), ["web", "Docs", "quiet"])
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
