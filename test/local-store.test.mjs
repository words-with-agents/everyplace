import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { compactDaily, maintain, openLocalStore } from "@everyplace/ai-recovery/local-store"

const HOUR = 3_600_000
const DAY = 24 * HOUR

function store(t) {
  const dir = mkdtempSync(join(tmpdir(), "local-store-"))
  const file = join(dir, "x.db")
  const db = openLocalStore(file)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, file }
}

test("a store opens private, in WAL, with a waiting lock and a bounded log", (t) => {
  const { db, file } = store(t)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal")
  assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 5000)
  assert.equal(db.prepare("PRAGMA journal_size_limit").get().journal_size_limit, 4 * 1024 * 1024)
})

test("maintain deletes old rows in batches, keeps the rest, and runs once an hour", (t) => {
  const { db } = store(t)
  db.exec("CREATE TABLE t (at INTEGER, state TEXT); CREATE TABLE r (n INTEGER)")
  const add = db.prepare("INSERT INTO t VALUES (?, ?)")
  for (let i = 0; i < 2500; i++) add.run(i, i % 2 ? "done" : "live")
  add.run(10_000, "done")
  for (let i = 0; i < 25; i++) db.prepare("INSERT INTO r VALUES (?)").run(i)
  const now = 5 * HOUR
  const budgets = [{ table: "t", column: "at", before: 5000, where: "state = 'done'" }, { table: "r", keep: 10 }]
  assert.equal(maintain(db, { budgets, now, batch: 100 }), true)
  // Live rows never age out, and the one new row stays.
  assert.equal(db.prepare("SELECT count(*) AS n FROM t").get().n, 1250 + 1)
  assert.deepEqual({ ...db.prepare("SELECT min(n) AS lo, count(*) AS n FROM r").get() }, { lo: 15, n: 10 })
  add.run(1, "done")
  assert.equal(maintain(db, { budgets, now: now + HOUR / 2, batch: 100 }), false)
  assert.equal(db.prepare("SELECT count(*) AS n FROM t WHERE at = 1").get().n, 1)
  assert.equal(maintain(db, { budgets, now: now + HOUR, batch: 100 }), true)
  assert.equal(db.prepare("SELECT count(*) AS n FROM t WHERE at = 1").get().n, 0)
})

test("maintain cuts the WAL back to nothing", (t) => {
  const { db, file } = store(t)
  db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT)")
  const add = db.prepare("INSERT INTO t VALUES (?)")
  for (let i = 0; i < 200; i++) add.run("x".repeat(4000))
  assert.ok(statSync(`${file}-wal`).size > 500_000)
  maintain(db, { now: 1 })
  assert.equal(statSync(`${file}-wal`).size, 0)
})

test("compactDaily folds old hourly rows into one row per day with min, max and last value, and repeats safely", (t) => {
  const { db } = store(t)
  db.exec("CREATE TABLE q (ts INTEGER, account TEXT, value REAL)")
  const add = db.prepare("INSERT INTO q VALUES (?, ?, ?)")
  const day1 = Date.UTC(2026, 0, 1)
  for (const [hour, value] of [[0, 5], [1, 2], [2, 9], [3, 4]]) add.run(day1 + hour * HOUR, "a", value)
  add.run(day1 + HOUR, "b", 7)
  add.run(day1 + DAY + HOUR, "a", 1)
  const spec = { source: "q", target: "q_daily", keys: ["account"], before: day1 + DAY + 12 * HOUR }
  compactDaily(db, spec)
  compactDaily(db, spec)
  assert.deepEqual(db.prepare("SELECT day, account, min, max, final FROM q_daily ORDER BY day, account").all().map(row => ({ ...row })), [
    { day: "2026-01-01", account: "a", min: 2, max: 9, final: 4 },
    { day: "2026-01-01", account: "b", min: 7, max: 7, final: 7 },
  ])
  // The second day is not over at the cut, so its sample stays hourly.
  assert.equal(db.prepare("SELECT count(*) AS n FROM q").get().n, 1)
})
