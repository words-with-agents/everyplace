import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { listActions, recordAction } from "../cli/src/actions.mjs"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
// @ts-expect-error plain JavaScript package
import { superviseOnce } from "../cli/src/recovery.mjs"
// @ts-expect-error plain JavaScript package
import { createT3 } from "./fixtures/recovery-t3.mjs"
// @ts-expect-error plain JavaScript package
import { open } from "../cli/src/usage/store.mjs"

const DAY = 86_400_000
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const tmp = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "data-limits-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
/** Lets the next open run its hourly cleanup again. */
const rewind = (file: string) => {
  const db = new DatabaseSync(file)
  db.exec("DELETE FROM store_maintenance")
  db.close()
}
const sql = (file: string, text: string) => {
  const db = new DatabaseSync(file)
  try {
    db.exec(text)
  } finally {
    db.close()
  }
}
const count = (file: string, table: string) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
  } finally {
    db.close()
  }
}

test("actions older than 90 days leave actions.db and newer ones stay", (t) => {
  const dir = tmp(t)
  const base = { kind: "revive", actor: "recovery", subjectKind: "thread", subject: "t", outcome: "ok" }
  recordAction(dir, { ...base, id: uuid(1), at: Date.now() - 91 * DAY })
  recordAction(dir, { ...base, id: uuid(2), at: Date.now() - 80 * DAY })
  rewind(join(dir, "actions.db"))
  recordAction(dir, { ...base, id: uuid(3), at: Date.now() })
  assert.deepEqual(listActions(dir, {}).map((row: { id: string }) => row.id).sort(), [uuid(2), uuid(3)])
})

test("the recovery ledger drops week-old deaths and claims and long-closed threads", async (t) => {
  const root = tmp(t)
  const dir = join(root, "data")
  const t3 = createT3(root)
  t3.ledger(dir)
  const now = Date.parse("2026-12-15T22:00:00Z")
  const pass = (at: number) => superviseOnce({ dir, t3dir: t3.t3dir, t3: t3.bin, now: at, send: false, memory: () => ({ low: false }), capacity: async () => undefined })
  await pass(now - 3 * DAY)
  const file = join(dir, "actions.db")
  sql(file, `
    INSERT INTO recovery_deaths VALUES ('old', 't', 'p', 'quota', ${now - 8 * DAY}), ('new', 't', 'p', 'quota', ${now - DAY});
    INSERT INTO recovery_claims VALUES ('old', ${now - 8 * DAY}), ('new', ${now - DAY});
    INSERT INTO recovery_threads (thread, state, entered_at, updated_at) VALUES
      ('closed', 'discharged', 0, ${now - 4 * DAY}), ('fresh', 'discharged', 0, ${now - DAY}), ('waiting', 'icu', 0, ${now - 4 * DAY});`)
  await pass(now)
  assert.equal(count(file, "recovery_deaths"), 1)
  assert.equal(count(file, "recovery_claims"), 1)
  const db = new DatabaseSync(file, { readOnly: true })
  assert.deepEqual(db.prepare("SELECT thread FROM recovery_threads ORDER BY thread").all().map((row: any) => row.thread), ["fresh", "waiting"])
  db.close()
})

test("usage.db keeps two years of events and drops attribution and session rows for expired events", (t) => {
  const data = tmp(t)
  open(data).close()
  const file = join(data, "usage", "usage.db")
  const now = Date.now()
  sql(file, `
    INSERT INTO events (id, source, kind, ts, end_ts) VALUES ('old', 'claude', 'model', ${now - 800 * DAY}, ${now - 800 * DAY}),
      ('new', 'claude', 'model', ${now - 30 * DAY}, ${now - 30 * DAY}),
      ('live-session', 'claude', 'session', ${now - 800 * DAY}, ${now - DAY}),
      ('gone', 'claude', 'session', ${now - 800 * DAY}, ${now - 800 * DAY});
    INSERT INTO model_attribution VALUES ('old', 'a', 'r', 1), ('new', 'a', 'r', 1);
    INSERT INTO session_state VALUES ('live-session', 'p', 'idle', 1), ('gone', 'p', 'idle', 1);
    DELETE FROM meta WHERE key = 'usage_orphans_cleaned';
    INSERT INTO model_attribution VALUES ('legacy', 'a', 'r', 1);
    INSERT INTO session_state VALUES ('legacy', 'p', 'idle', 1);
    INSERT INTO files VALUES ('f', '{}', 1);`)
  rewind(file)
  const exec = t.mock.method(DatabaseSync.prototype, "exec")
  open(data).close()
  open(data).close()
  const checkpoints = exec.mock.calls.filter(call => /wal_checkpoint/i.test(call.arguments[0]))
  exec.mock.restore()
  assert.equal(checkpoints.length, 1)
  const db = new DatabaseSync(file, { readOnly: true })
  const ids = (table: string) => db.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map((row: any) => row.id)
  assert.deepEqual(ids("events"), ["live-session", "new"])
  assert.deepEqual(ids("model_attribution"), ["new"])
  assert.deepEqual(ids("session_state"), ["live-session"])
  assert.deepEqual(ids("files"), ["f"])
  db.close()
})

test("usage.db hourly maintenance prunes expired events via RETURNING id and PK deletes with zero full orphan scans", (t) => {
  const data = tmp(t)
  open(data).close()
  const file = join(data, "usage", "usage.db")
  const now = Date.now()
  sql(file, `
    INSERT INTO events (id, source, kind, ts, end_ts) VALUES
      ('recent', 'claude', 'model', ${now - 10 * DAY}, ${now - 10 * DAY}),
      ('live-session', 'claude', 'session', ${now - 800 * DAY}, ${now - DAY});
    INSERT INTO model_attribution VALUES ('recent', 'human', 'r1', 1);
    INSERT INTO session_state VALUES ('live-session', 'p', 'idle', 1), ('sentinel', 'p', 'idle', 1);`)
  const check = new DatabaseSync(file, { readOnly: true })
  const eventsPlan = check.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM events WHERE coalesce(ts, end_ts) < ? AND coalesce(end_ts, ts) < ? LIMIT 1")
    .all(now - 730 * DAY, now - 730 * DAY)
    .map(row => String(row.detail))
    .join(" | ")
  const attrPlan = check.prepare("EXPLAIN QUERY PLAN DELETE FROM model_attribution WHERE id IN (SELECT value FROM json_each(?))")
    .all('["a"]')
    .map(row => String(row.detail))
    .join(" | ")
  const sessPlan = check.prepare("EXPLAIN QUERY PLAN DELETE FROM session_state WHERE id IN (SELECT value FROM json_each(?))")
    .all('["a"]')
    .map(row => String(row.detail))
    .join(" | ")
  check.close()
  assert.match(eventsPlan, /USING INDEX events_ts/)
  assert.match(attrPlan, /SEARCH model_attribution USING COVERING INDEX/)
  assert.match(sessPlan, /SEARCH session_state USING COVERING INDEX/)

  // When 0 events are expired, maintenance leaves all live and sentinel rows intact.
  rewind(file)
  open(data).close()
  assert.equal(count(file, "session_state"), 2)

  // Seed >1 batch (1,050 expired events across model + session) so multi-batch RETURNING id + PK deletes are exercised.
  const writer = new DatabaseSync(file)
  try {
    const insEvent = writer.prepare("INSERT INTO events (id, source, kind, ts, end_ts) VALUES (?, 'claude', ?, ?, ?)")
    const insAttr = writer.prepare("INSERT INTO model_attribution VALUES (?, 'human', 'r0', 1)")
    const insSess = writer.prepare("INSERT INTO session_state VALUES (?, 'p', 'idle', 1)")
    const oldTs = now - 800 * DAY
    writer.exec("BEGIN")
    for (let i = 0; i < 1050; i++) {
      const id = `expired-${i}`
      const isSess = i % 5 === 0
      insEvent.run(id, isSess ? "session" : "model", oldTs, oldTs)
      if (isSess) insSess.run(id)
      else insAttr.run(id)
    }
    writer.exec("COMMIT")
  } finally {
    writer.close()
  }

  rewind(file)
  open(data).close()
  const after = new DatabaseSync(file, { readOnly: true })
  try {
    const ids = (table: string) => after.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map(row => String(row.id))
    assert.deepEqual(ids("events"), ["live-session", "recent"])
    assert.deepEqual(ids("model_attribution"), ["recent"])
    // 'sentinel' has no events row and remains untouched, proving 0 full orphan scans occurred.
    assert.deepEqual(ids("session_state"), ["live-session", "sentinel"])
  } finally {
    after.close()
  }
})

test("usage.db expiry maintenance prunes expired days from daily_summary and daily_tokens while keeping live sessions", (t) => {
  const data = tmp(t)
  open(data).close()
  const file = join(data, "usage", "usage.db")
  const now = Date.now()
  const expiredTs = now - 800 * DAY
  const recentTs = now - 10 * DAY
  const expiredDay = new Date(expiredTs).toISOString().slice(0, 10)
  const recentDay = new Date(recentTs).toISOString().slice(0, 10)

  // Seed expired + recent tool/model rows and a live-session whose ts is expired but end_ts is recent.
  sql(file, `
    INSERT INTO events (id, source, kind, name, server, ts, end_ts, duration_ms, error) VALUES
      ('old-tool', 'claude', 'tool', 'Bash', '', ${expiredTs}, ${expiredTs + 100}, 100, 0),
      ('new-tool', 'claude', 'tool', 'Read', '', ${recentTs}, ${recentTs + 50}, 50, 0),
      ('live-sess', 'claude', 'session', 'claude', '', ${expiredTs}, ${now - DAY}, NULL, 0);
    INSERT INTO events (id, source, kind, name, ts, input, cache_read, cache_write, output) VALUES
      ('old-model', 'claude', 'model', 'claude-sonnet-4-5', ${expiredTs}, 100, 0, 0, 20),
      ('new-model', 'claude', 'model', 'claude-sonnet-4-5', ${recentTs}, 200, 0, 0, 40);
  `)
  // Rebuild daily cache (while store_maintenance is still fresh so expiry does NOT run yet).
  open(data).close()
  const before = new DatabaseSync(file, { readOnly: true })
  assert.equal((before.prepare("SELECT value FROM meta WHERE key = 'daily_cache_ok'").get() as any)?.value, "1")
  assert.equal((before.prepare("SELECT count(*) AS n FROM daily_summary WHERE day = ?").get(expiredDay) as any).n, 2)
  assert.equal((before.prepare("SELECT count(*) AS n FROM daily_tokens WHERE day = ?").get(expiredDay) as any).n, 1)
  before.close()

  // Rewind store_maintenance so hourly maintenance expires old rows and refreshes daily rollups incrementally.
  rewind(file)
  open(data).close()
  const after = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal((after.prepare("SELECT value FROM meta WHERE key = 'daily_cache_ok'").get() as any)?.value, "1")
    const summaryRows = after.prepare("SELECT day, kind, name FROM daily_summary ORDER BY day, kind, name").all().map((row: any) => ({ ...row }))
    assert.deepEqual(summaryRows, [
      { day: expiredDay, kind: "session", name: "claude" },
      { day: recentDay, kind: "tool", name: "Read" },
    ])
    const tokenRows = after.prepare("SELECT day, name, input, output FROM daily_tokens ORDER BY day, name").all().map((row: any) => ({ ...row }))
    assert.deepEqual(tokenRows, [
      { day: recentDay, name: "claude-sonnet-4-5", input: 200, output: 40 },
    ])
  } finally {
    after.close()
  }
})

test("workflows.db is opened through the shared store, so it is cleaned and its log truncated", async (t) => {
  const home = tmp(t)
  const data = join(home, "data")
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: data }
  mkdirSync(join(home, ".claude", "projects"), { recursive: true })
  const code = await main(["workflows", "--workflow-project", "/p", "--workflow-tool", "drop.publish", "--workflow-source", "claude"], { env, log: () => {} })
  assert.equal(code, 0)
  const file = readdirSync(data, { recursive: true, withFileTypes: true }).filter(entry => entry.name === "workflows.db").map(entry => join(entry.parentPath, entry.name))[0]!
  assert.equal(count(file, "store_maintenance"), 1)
})
