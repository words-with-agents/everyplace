import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
