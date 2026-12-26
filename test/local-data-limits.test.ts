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

test("usage.db keeps two years of events and drops attribution rows left without one", (t) => {
  const data = tmp(t)
  open(data).close()
  const file = join(data, "usage", "usage.db")
  const now = Date.now()
  sql(file, `
    INSERT INTO events (id, source, kind, ts, end_ts) VALUES ('old', 'claude', 'model', ${now - 800 * DAY}, ${now - 800 * DAY}),
      ('new', 'claude', 'model', ${now - 30 * DAY}, ${now - 30 * DAY}),
      ('live-session', 'claude', 'session', ${now - 800 * DAY}, ${now - DAY});
    INSERT INTO model_attribution VALUES ('old', 'a', 'r', 1), ('new', 'a', 'r', 1);
    INSERT INTO session_state VALUES ('live-session', 'p', 'idle', 1), ('gone', 'p', 'idle', 1);
    INSERT INTO files VALUES ('f', '{}', 1);`)
  rewind(file)
  open(data).close()
  const db = new DatabaseSync(file, { readOnly: true })
  const ids = (table: string) => db.prepare(`SELECT id FROM ${table} ORDER BY id`).all().map((row: any) => row.id)
  assert.deepEqual(ids("events"), ["live-session", "new"])
  assert.deepEqual(ids("model_attribution"), ["new"])
  assert.deepEqual(ids("session_state"), ["live-session"])
  assert.deepEqual(ids("files"), ["f"])
  db.close()
})

test("usage.db hourly maintenance uses the events_ts index and skips orphan scans when nothing expired", (t) => {
  const data = tmp(t)
  open(data).close()
  const file = join(data, "usage", "usage.db")
  const now = Date.now()
  sql(file, `
    INSERT INTO events (id, source, kind, ts, end_ts) VALUES ('recent', 'claude', 'model', ${now - 10 * DAY}, ${now - 10 * DAY});
    INSERT INTO model_attribution VALUES ('recent', 'human', 'r1', 1);
    INSERT INTO session_state VALUES ('sentinel', 'p', 'idle', 1);`)
  const check = new DatabaseSync(file, { readOnly: true })
  const plan = check.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM events WHERE coalesce(ts, end_ts) < ? AND coalesce(end_ts, ts) < ? LIMIT 1")
    .all(now - 730 * DAY, now - 730 * DAY)
    .map((row: any) => String(row.detail))
    .join(" | ")
  check.close()
  assert.match(plan, /USING INDEX events_ts/)

  // When 0 events are expired, maintenance must not scan model_attribution or session_state.
  rewind(file)
  open(data).close()
  assert.equal(count(file, "session_state"), 1)

  // Once an event expires, both the expired event and orphaned child rows are cleaned up.
  sql(file, `
    INSERT INTO events (id, source, kind, ts, end_ts) VALUES ('expired', 'claude', 'model', ${now - 800 * DAY}, ${now - 800 * DAY});
    INSERT INTO model_attribution VALUES ('expired', 'human', 'r0', 1);`)
  rewind(file)
  open(data).close()
  assert.equal(count(file, "events"), 1)
  assert.equal(count(file, "model_attribution"), 1)
  assert.equal(count(file, "session_state"), 0)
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
