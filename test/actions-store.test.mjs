import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { Worker } from "node:worker_threads"
import { actionCursor, listActions, maintainActions, openActions, recordAction, updateAction } from "../cli/src/actions.mjs"

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const base = { kind: "revive", actor: "recovery", subjectKind: "thread", subject: "t-1", outcome: "pending" }
const withDir = (run) => {
  const dir = mkdtempSync(join(tmpdir(), "actions-"))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("an action is saved once, in a private file, and a repeated id changes nothing", () => withDir((dir) => {
  const id = recordAction(dir, { ...base, at: 10, cause: "quota", detail: { title: "Fix login" } })
  assert.equal(recordAction(dir, { ...base, id, at: 99, outcome: "failed" }), id)
  assert.deepEqual(listActions(dir), [{ id, at: 10, kind: "revive", actor: "recovery", subjectKind: "thread", subject: "t-1", cause: "quota", outcome: "pending", parentId: null, detail: { title: "Fix login" } }])
  assert.equal(statSync(join(dir, "actions.db")).mode & 0o077, 0)
}))

test("unknown kinds, causes and outcomes are refused before they reach the file", () => withDir((dir) => {
  for (const bad of [{ kind: "reboot" }, { actor: "me" }, { subjectKind: "pod" }, { cause: "rain" }, { outcome: "done" }, { subject: "" }, { id: "x" }, { parentId: "x" }])
    assert.throws(() => recordAction(dir, { ...base, ...bad }), /must be|non-empty/)
  assert.deepEqual(listActions(dir), [])
}))

test("an update sets the outcome and merges detail", () => withDir((dir) => {
  const id = recordAction(dir, { ...base, at: 5, detail: { title: "T" } })
  assert.equal(updateAction(dir, id, { outcome: "ok", detail: { attempt: 2 } }), true)
  assert.deepEqual(listActions(dir)[0], { ...listActions(dir)[0], outcome: "ok", detail: { title: "T", attempt: 2 } })
  assert.equal(updateAction(dir, "missing", { outcome: "ok" }), false)
  assert.throws(() => updateAction(dir, id, { outcome: "nope" }), /outcome/)
}))

test("lists newest first, filtered, with a cursor for older pages", () => withDir((dir) => {
  const ids = [1, 2, 3, 4].map(at => recordAction(dir, { ...base, at, subject: at % 2 ? "odd" : "even", kind: at === 4 ? "park" : "revive" }))
  assert.deepEqual(listActions(dir, { after: 1 }).map(row => row.at), [4, 3, 2])
  assert.deepEqual(listActions(dir, { subject: "odd" }).map(row => row.id), [ids[2], ids[0]])
  assert.deepEqual(listActions(dir, { kind: "park" }).map(row => row.id), [ids[3]])
  const page = listActions(dir, { limit: 2 })
  assert.deepEqual(listActions(dir, { limit: 2, before: actionCursor(page[1]) }).map(row => row.at), [2, 1])
  assert.throws(() => listActions(dir, { before: "junk" }), /cursor/)
}))

test("actions with the same time page without gaps", () => withDir((dir) => {
  for (let i = 0; i < 5; i++) recordAction(dir, { ...base, at: 7, id: uuid(i) })
  const seen = []
  for (let before; ;) {
    const page = listActions(dir, { limit: 2, before })
    if (!page.length) break
    seen.push(...page.map(row => row.id))
    before = actionCursor(page.at(-1))
  }
  assert.deepEqual(seen, [4, 3, 2, 1, 0].map(uuid))
}))

test("reading a computer that never recorded anything returns nothing and creates no file", () => withDir((dir) => {
  assert.deepEqual(listActions(dir), [])
  assert.equal(updateAction(dir, uuid(1), { outcome: "ok" }), false)
  assert.equal(existsSync(join(dir, "actions.db")), false)
}))

test("reusing an open handle records, updates, lists and maintains without reopening", () => withDir((dir) => {
  const db = openActions(dir)
  try {
    const now = Date.now()
    const oldId = recordAction(db, { ...base, id: uuid(0), at: now - 95 * 86_400_000 })
    const ids = []
    for (let i = 1; i <= 100; i++) {
      const id = recordAction(db, { ...base, id: uuid(i), at: now - (100 - i), subject: `t-${i}`, detail: { step: 1 } })
      assert.equal(updateAction(db, id, { outcome: "ok", detail: { step: 2, i } }), true)
      ids.push(id)
    }
    const rows = listActions(db, { limit: 200 })
    assert.equal(rows.length, 101)
    assert.equal(rows[0].id, ids.at(-1))
    assert.deepEqual(rows[0].detail, { step: 2, i: 100 })
    assert.equal(rows[0].outcome, "ok")
    assert.equal(maintainActions(db, now), false)
    assert.equal(maintainActions(db, now + 2 * 3_600_000), true)
    const after = listActions(db, { limit: 200 })
    assert.equal(after.length, 100)
    assert.equal(after.some(row => row.id === oldId), false)
  } finally {
    db.close()
  }
}))

test("writers that start together all record and read without a lock error", async (t) => {
  const module = JSON.stringify(new URL("../cli/src/actions.mjs", import.meta.url).href)
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), "actions-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const gate = new Int32Array(new SharedArrayBuffer(4))
    await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
      const worker = new Worker(`
        const { workerData: { dir, gate, base } } = require("node:worker_threads")
        import(${module}).then(({ recordAction, listActions }) => {
          if (Atomics.add(gate, 0, 1) === 5) Atomics.notify(gate, 0)
          for (let n; (n = Atomics.load(gate, 0)) < 6;) Atomics.wait(gate, 0, n, 50)
          for (let i = 0; i < 5; i++) {
            recordAction(dir, base)
            listActions(dir)
          }
        })`, { eval: true, workerData: { dir, gate, base } })
      worker.on("error", reject)
      worker.on("exit", resolve)
    })))
    assert.equal(listActions(dir).length, 30)
  }
})

test("cursor pagination and kind filters use indexed seeks and migrate existing databases", () => withDir((dir) => {
  const db = openActions(dir)
  try {
    for (let i = 0; i < 6; i++)
      recordAction(db, { ...base, id: uuid(i), at: i < 3 ? 10 : 20, kind: i % 2 ? "park" : "revive" })

    const explain = (filter) => {
      let query = ""
      let args = []
      const spy = {
        prepare(sql) {
          const stmt = db.prepare(sql)
          if (sql.startsWith("SELECT id,")) {
            query = sql
            return { all: (...params) => { args = params; return stmt.all(...params) } }
          }
          return stmt
        },
      }
      const rows = listActions(spy, filter)
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args).map(row => row.detail).join(" | ")
      return { rows, plan }
    }

    const first = listActions(db, { limit: 2 })
    const cursorRes = explain({ before: actionCursor(first[1]), limit: 2 })
    assert.match(cursorRes.plan, /USING INDEX actions_at \(\(at,id\)<\(\?,\?\)\)/)
    assert.deepEqual(cursorRes.rows.map(row => row.id), [uuid(3), uuid(2)])

    const kindRes = explain({ kind: "park", limit: 2 })
    assert.match(kindRes.plan, /USING INDEX actions_kind \(kind=\?\)/)
    assert.deepEqual(kindRes.rows.map(row => row.id), [uuid(5), uuid(3)])

    const kindCursorRes = explain({ kind: "park", before: actionCursor(kindRes.rows[1]), limit: 2 })
    assert.match(kindCursorRes.plan, /USING INDEX actions_kind \(kind=\? AND \(at,id\)<\(\?,\?\)\)/)
    assert.deepEqual(kindCursorRes.rows.map(row => row.id), [uuid(1)])

    // Legacy databases without actions_kind get the index on next openActions().
    db.exec("DROP INDEX actions_kind")
  } finally {
    db.close()
  }
  const migrated = openActions(dir)
  try {
    assert.ok(migrated.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'actions_kind'").get())
  } finally {
    migrated.close()
  }
}))

test("actions_subject_id migrates legacy actions_subject, avoids TEMP B-TREE on subject+kind, and pages same-ms cursors", () => withDir((dir) => {
  // Build a legacy actions.db with the old actions_subject (subject, at DESC) index.
  const file = join(dir, "actions.db")
  const legacy = new DatabaseSync(file)
  try {
    legacy.exec(`
      CREATE TABLE actions (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
        subject_kind TEXT NOT NULL, subject TEXT NOT NULL, cause TEXT, outcome TEXT NOT NULL,
        parent_id TEXT, detail TEXT
      );
      CREATE INDEX actions_at ON actions (at DESC, id DESC);
      CREATE INDEX actions_subject ON actions (subject, at DESC);
      CREATE INDEX actions_kind ON actions (kind, at DESC, id DESC);
    `)
    const ins = legacy.prepare(
      "INSERT INTO actions (id, at, kind, actor, subject_kind, subject, cause, outcome, parent_id, detail) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)",
    )
    for (let i = 0; i < 6; i++) {
      ins.run(uuid(i), 50, i % 2 === 0 ? "revive" : "park", "recovery", "thread", "t-legacy", "ok")
    }
    ins.run(uuid(99), 50, "revive", "recovery", "thread", "t-other", "ok")
  } finally {
    legacy.close()
  }

  // Read-only listActions stays backwards-compatible with an unmigrated legacy DB.
  const beforeMig = listActions(dir, { subject: "t-legacy", kind: "revive" })
  assert.deepEqual(beforeMig.map(r => r.id), [uuid(4), uuid(2), uuid(0)])

  // Opening for write auto-migrates once: adds actions_subject_id and drops actions_subject.
  const db = openActions(dir)
  try {
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'actions'").all().map(r => r.name)
    assert.ok(indexes.includes("actions_subject_id"), `expected actions_subject_id in ${indexes.join(", ")}`)
    assert.ok(!indexes.includes("actions_subject"), `expected legacy actions_subject to be dropped, got ${indexes.join(", ")}`)

    // Raw EXPLAIN QUERY PLAN for WHERE subject = ? AND kind = ? ORDER BY at DESC, id DESC uses actions_subject_kind without TEMP B-TREE.
    const rawPlan = db.prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM actions WHERE subject = ? AND kind = ? ORDER BY at DESC, id DESC LIMIT ?",
    ).all("t-legacy", "revive", 10).map(r => r.detail).join(" | ")
    assert.match(rawPlan, /USING COVERING INDEX actions_subject_kind \(subject=\? AND kind=\?\)/)
    assert.doesNotMatch(rawPlan, /TEMP B-TREE/)

    const explain = (filter) => {
      let query = ""
      let args = []
      const spy = {
        prepare(sql) {
          const stmt = db.prepare(sql)
          if (sql.startsWith("SELECT id,")) {
            query = sql
            return { all: (...params) => { args = params; return stmt.all(...params) } }
          }
          return stmt
        },
      }
      const rows = listActions(spy, filter)
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args).map(row => row.detail).join(" | ")
      return { rows, plan }
    }

    // Same-ms cursor pagination with (at, id) on subject + kind uses actions_subject_kind with no TEMP B-TREE.
    const page1 = explain({ subject: "t-legacy", kind: "revive", limit: 2 })
    assert.match(page1.plan, /USING INDEX actions_subject_kind \(subject=\? AND kind=\?\)/)
    assert.doesNotMatch(page1.plan, /TEMP B-TREE/)
    assert.deepEqual(page1.rows.map(r => r.id), [uuid(4), uuid(2)])

    const page2 = explain({ subject: "t-legacy", kind: "revive", before: actionCursor(page1.rows[1]), limit: 2 })
    assert.match(page2.plan, /USING INDEX actions_subject_kind \(subject=\? AND kind=\? AND \(at,id\)<\(\?,\?\)\)/)
    assert.doesNotMatch(page2.plan, /TEMP B-TREE/)
    assert.deepEqual(page2.rows.map(r => r.id), [uuid(0)])

    const page3 = explain({ subject: "t-legacy", kind: "revive", before: actionCursor(page2.rows[0]), limit: 2 })
    assert.deepEqual(page3.rows, [])
  } finally {
    db.close()
  }
}))

test("a database from the previous release gains the subject and kind index once, and every filter returns the same page before and after", () => withDir((dir) => {
  const old = new DatabaseSync(join(dir, "actions.db"))
  const saved = []
  try {
    old.exec(`
      CREATE TABLE actions (
        id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL,
        subject_kind TEXT NOT NULL, subject TEXT NOT NULL, cause TEXT, outcome TEXT NOT NULL,
        parent_id TEXT, detail TEXT
      );
      CREATE INDEX actions_at ON actions (at DESC, id DESC);
      CREATE INDEX actions_kind ON actions (kind, at DESC, id DESC);
      CREATE INDEX actions_subject_id ON actions (subject, at DESC, id DESC);
    `)
    const insert = old.prepare("INSERT INTO actions VALUES (?, ?, ?, 'recovery', 'thread', ?, NULL, 'ok', NULL, NULL)")
    // Three actions share each millisecond, so pages also split between equal times.
    for (let i = 0; i < 60; i++) {
      const row = { id: uuid(i * 7 % 60), at: 100 + Math.floor(i / 3), kind: i % 4 ? "revive" : "park", subject: i % 5 ? "t-1" : "t-2" }
      insert.run(row.id, row.at, row.kind, row.subject)
      saved.push(row)
    }
  } finally {
    old.close()
  }
  saved.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))

  const cases = []
  for (const subject of [undefined, "t-1", "t-2", "absent"])
    for (const kind of [undefined, "revive", "park", "warm"])
      for (const after of [undefined, 99, 108, 200])
        for (const cursor of [undefined, saved[0], saved[25], saved[59]])
          for (const limit of [1, 7, 100]) cases.push({ subject, kind, after, cursor, limit })
  const expected = ({ subject, kind, after, cursor, limit }) => saved
    .filter(row => (!subject || row.subject === subject) && (!kind || row.kind === kind) && (after === undefined || row.at > after)
      && (!cursor || row.at < cursor.at || (row.at === cursor.at && row.id < cursor.id)))
    .slice(0, limit).map(row => row.id)
  const verify = (target) => {
    for (const { cursor, ...filter } of cases)
      assert.deepEqual(listActions(target, { ...filter, before: cursor && actionCursor(cursor) }).map(row => row.id), expected({ ...filter, cursor }), JSON.stringify({ ...filter, cursor }))
  }

  const reader = openActions(dir, { create: false })
  try { verify(reader) } finally { reader.close() }
  let version
  for (let open = 0; open < 2; open++) {
    const db = openActions(dir)
    try {
      assert.deepEqual(db.prepare("PRAGMA index_xinfo(actions_subject_kind)").all().filter(column => column.key).map(column => [column.name, column.desc]),
        [["subject", 0], ["kind", 0], ["at", 1], ["id", 1]])
      const current = db.prepare("PRAGMA schema_version").get().schema_version
      assert.equal(current, version ?? current, "a second open changes no schema")
      version = current
      verify(db)
    } finally {
      db.close()
    }
  }
}))
