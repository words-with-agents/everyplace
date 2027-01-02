import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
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

test("maintain truncates when writing statistics pushes the WAL over the limit", (t) => {
  const { db, file } = store(t)
  db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE items(id INTEGER PRIMARY KEY, value TEXT UNIQUE); INSERT INTO items VALUES (1, 'x')")
  const size = () => statSync(`${file}-wal`).size
  const frame = db.prepare("PRAGMA page_size").get().page_size + 24
  const limit = 4 * 1024 * 1024
  maintain(db, {
    beforeCheckpoint() {
      // Each user_version write appends one page. Leave less than a frame for optimize.
      const writes = Math.floor((limit - size()) / frame)
      for (let i = 0; i < writes; i++) db.exec(`PRAGMA user_version = ${i + 1}`)
      assert.ok(size() <= limit && size() + frame > limit)
      return false
    },
  })
  assert.equal(size(), 0)
})

test("maintain truncates for large WALs, budget deletes and callbacks unless they report no changes", (t) => {
  // 1. 0 deletions, no beforeCheckpoint, -wal <= WAL_LIMIT (4 MiB): skip wal_checkpoint(TRUNCATE).
  {
    const { db, file } = store(t)
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT)")
    const add = db.prepare("INSERT INTO t VALUES (?)")
    db.exec("BEGIN")
    for (let i = 0; i < 200; i++) add.run("x".repeat(4000))
    db.exec("COMMIT")
    const walBefore = statSync(`${file}-wal`).size
    assert.ok(walBefore > 500_000 && walBefore <= 4 * 1024 * 1024)
    const execSql = []
    const origExec = db.exec.bind(db)
    db.exec = (sql) => {
      execSql.push(sql)
      return origExec(sql)
    }
    try {
      assert.equal(maintain(db, { now: 1 }), true)
    } finally {
      db.exec = origExec
    }
    assert.equal(execSql.some(sql => /wal_checkpoint/i.test(sql)), false, execSql.join(" | "))
    assert.ok(statSync(`${file}-wal`).size >= walBefore)
  }

  // 2. 0 deletions, no beforeCheckpoint, -wal > WAL_LIMIT (4 MiB): truncate WAL to 0.
  {
    const { db, file } = store(t)
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT)")
    const add = db.prepare("INSERT INTO t VALUES (?)")
    db.exec("BEGIN")
    for (let i = 0; i < 1200; i++) add.run("x".repeat(4000))
    db.exec("COMMIT")
    assert.ok(statSync(`${file}-wal`).size > 4 * 1024 * 1024)
    assert.equal(maintain(db, { now: 1 }), true)
    assert.equal(statSync(`${file}-wal`).size, 0)
  }

  // 3. deleted > 0 with small -wal <= WAL_LIMIT: truncate WAL to 0.
  {
    const { db, file } = store(t)
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (at INTEGER, v TEXT)")
    const add = db.prepare("INSERT INTO t VALUES (?, ?)")
    db.exec("BEGIN")
    for (let i = 0; i < 50; i++) add.run(i, "x".repeat(4000))
    db.exec("COMMIT")
    assert.ok(statSync(`${file}-wal`).size > 100_000 && statSync(`${file}-wal`).size <= 4 * 1024 * 1024)
    assert.equal(maintain(db, { now: 1, budgets: [{ table: "t", column: "at", before: 10 }], beforeCheckpoint: () => false }), true)
    assert.equal(statSync(`${file}-wal`).size, 0)
  }

  // 4. 0 deletions with beforeCheckpoint and small -wal <= WAL_LIMIT: truncate WAL to 0.
  {
    const { db, file } = store(t)
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT)")
    const add = db.prepare("INSERT INTO t VALUES (?)")
    db.exec("BEGIN")
    for (let i = 0; i < 50; i++) add.run("x".repeat(4000))
    db.exec("COMMIT")
    assert.ok(statSync(`${file}-wal`).size > 100_000 && statSync(`${file}-wal`).size <= 4 * 1024 * 1024)
    let ran = 0
    assert.equal(maintain(db, { now: 1, beforeCheckpoint: () => { ran++; return false } }), true)
    assert.ok(statSync(`${file}-wal`).size > 0)
    assert.equal(maintain(db, { now: 1 + HOUR, beforeCheckpoint: () => { ran++ } }), true)
    assert.equal(ran, 2)
    assert.equal(statSync(`${file}-wal`).size, 0)
  }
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

test("compactDaily handles empty keys, NULL key values, negative values and unsorted timestamps", (t) => {
  const { db } = store(t)
  db.exec("CREATE TABLE m (ts INTEGER, account TEXT, metric TEXT, value REAL)")
  const day1 = Date.UTC(2026, 0, 1)
  const add = db.prepare("INSERT INTO m VALUES (?, ?, ?, ?)")
  // Insert out of timestamp order, with NULL key, negative and zero values.
  add.run(day1 + 5 * HOUR, "a", null, -3)
  add.run(day1 + 1 * HOUR, "a", null, 10)
  add.run(day1 + 3 * HOUR, "a", null, 0)
  add.run(day1 + 2 * HOUR, "b", "cpu", 4)
  add.run(day1 + 4 * HOUR, "b", "cpu", 0)
  const plans = []
  const prepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    if (/^\s*(?:WITH|INSERT)\b/i.test(sql)) plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all().map(r => r.detail))
    return prepare(sql)
  }
  try {
    compactDaily(db, { source: "m", target: "m_daily", keys: ["account", "metric"], before: day1 + DAY })
  } finally {
    db.prepare = prepare
  }
  assert.ok(plans.length > 0 && !plans.some(d => d.includes("CORRELATED")), plans.join(" | "))
  assert.deepEqual(db.prepare("SELECT day, account, metric, min, max, final FROM m_daily ORDER BY account, metric").all().map(row => ({ ...row })), [
    { day: "2026-01-01", account: "a", metric: null, min: -3, max: 10, final: -3 },
    { day: "2026-01-01", account: "b", metric: "cpu", min: 0, max: 4, final: 0 },
  ])

  // Also works with no key columns (keys = []).
  db.exec("CREATE TABLE s (ts INTEGER, value REAL)")
  db.prepare("INSERT INTO s VALUES (?, ?), (?, ?), (?, ?)").run(day1 + 3 * HOUR, -1, day1 + 1 * HOUR, 8, day1 + 2 * HOUR, 2)
  compactDaily(db, { source: "s", target: "s_daily", before: day1 + DAY })
  assert.deepEqual(db.prepare("SELECT day, min, max, final FROM s_daily").all().map(row => ({ ...row })), [
    { day: "2026-01-01", min: -1, max: 8, final: -1 },
  ])
})

test("non-WAL stores use synchronous = NORMAL and maintain skips wal_checkpoint and write locks when fresh", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "local-store-nowal-"))
  const file = join(dir, "nowal.db")
  const db = openLocalStore(file, { wal: false })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "delete")
  assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 1)

  const execSql = []
  const origExec = db.exec.bind(db)
  db.exec = (sql) => {
    execSql.push(sql)
    return origExec(sql)
  }
  try {
    assert.equal(maintain(db, { now: 10 * HOUR }), true)
  } finally {
    db.exec = origExec
  }
  assert.equal(execSql.some(sql => /wal_checkpoint/i.test(sql)), false, execSql.join(" | "))
  assert.equal(execSql.filter(sql => /^\s*BEGIN\b/i.test(sql)).length, 1, execSql.join(" | "))

  // When fresh, maintain must stay read-only even while another connection holds a shared read lock.
  const reader = openLocalStore(file, { wal: false })
  t.after(() => reader.close())
  reader.exec("BEGIN")
  reader.prepare("SELECT at FROM store_maintenance").get()
  try {
    assert.equal(maintain(db, { now: 10 * HOUR + 1000 }), false)
  } finally {
    reader.exec("COMMIT")
  }
})

test("maintain refreshes stale statistics for tables this connection has not queried", async (t) => {
  for (const [name, options] of [["WAL", {}], ["rollback journal", { wal: false }]]) {
    await t.test(name, (t) => {
      const dir = mkdtempSync(join(tmpdir(), "local-store-stats-"))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const file = join(dir, "x.db")
      const use = (fn) => {
        const db = openLocalStore(file, options)
        try {
          return fn(db)
        } finally {
          db.close()
        }
      }
      const fill = (db, from, to) => db.prepare(`
        WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
        INSERT INTO t SELECT i, 'o' || i FROM n`).run(from, to)
      const rows = db => Number(db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 't_origin'").get().stat.split(" ")[0])
      const plan = db => db.prepare("EXPLAIN QUERY PLAN SELECT * FROM t WHERE origin = ?").all("o7").map(row => row.detail).join(" | ")

      use((db) => {
        db.exec("CREATE TABLE t (id INTEGER, origin TEXT); CREATE INDEX t_origin ON t (origin)")
        fill(db, 1, 1)
        assert.equal(maintain(db, { now: HOUR }), true)
        assert.equal(rows(db), 1)
      })
      use(db => fill(db, 2, 5000))
      use((db) => {
        assert.equal(rows(db), 1)
        assert.match(plan(db), /^SCAN t$/)
      })
      use((db) => {
        assert.equal(maintain(db, { now: 2 * HOUR }), true)
        assert.equal(rows(db), 5000)
        assert.match(plan(db), /^SEARCH t USING INDEX t_origin/)
      })
      // Statistics within ten times of the table size stay as they are.
      use((db) => {
        fill(db, 5001, 5100)
        assert.equal(maintain(db, { now: 3 * HOUR }), true)
        assert.equal(rows(db), 5000)
      })
    })
  }
})

test("maintain refreshes statistics in memory and inside the caller's transaction", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("CREATE TABLE t (id INTEGER); CREATE INDEX t_id ON t (id); INSERT INTO t VALUES (1); BEGIN")
    assert.equal(maintain(db, { now: HOUR }), true)
    assert.equal(db.isTransaction, true)
    assert.equal(db.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 't_id'").get().stat, "1 1")
    db.exec("ROLLBACK")
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'store_maintenance'").get().n, 0)
  } finally {
    db.close()
  }
})
