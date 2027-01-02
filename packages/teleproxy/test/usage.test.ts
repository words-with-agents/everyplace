import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import test, { type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { Worker } from "node:worker_threads"
import { recordUsage } from "../src/usage.ts"

function setup(t: TestContext, flushIntervalMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "usage-busy-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const usage = recordUsage(dir, true, flushIntervalMs)
  t.after(() => usage.close())
  const record = (count: number) => {
    for (let i = 0; i < count; i++) {
      usage.request({
        endpoint: "/v1/responses", route: "native", client: "codex", failed: i % 4 === 0, bytes: 5, durationMs: 3,
        tokens: { input: 7, cached: 2, output: 4, reasoning: 1 },
      })
      usage.signals!(new Set(["idea"]))
    }
  }
  const file = join(dir, "teleproxy.db")
  const totals = () => {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      return [
        "SELECT sum(requests) AS requests, sum(errors) AS errors, sum(bytes) AS bytes, sum(durationMs) AS durationMs FROM requests",
        "SELECT sum(requests) AS requests, sum(input) AS input, sum(cached) AS cached, sum(output) AS output, sum(reasoning) AS reasoning FROM client_tokens",
        "SELECT sum(hits) AS hits FROM prompt_signals",
      ].map(sql => Object.values(db.prepare(sql).get()!))
    } finally {
      db.close()
    }
  }
  return { usage, record, file, totals }
}

const expected = (count: number) => [[count, count / 4, count * 5, count * 3], [count, count * 7, count * 2, count * 4, count], [count]]

/** Holds the write lock from another thread, because close() blocks this one. */
async function lockFor(t: TestContext, file: string, ms: number) {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads")
    const db = new (require("node:sqlite").DatabaseSync)(workerData.file)
    db.exec("BEGIN IMMEDIATE")
    parentPort.postMessage("locked")
    setTimeout(() => { db.exec("COMMIT"); db.close() }, workerData.ms)`, { eval: true, workerData: { file, ms } })
  const exited = once(worker, "exit")
  t.after(() => exited)
  await once(worker, "message")
  return { exited }
}

test("a periodic flush returns at once while another process writes and retries with exact totals", { timeout: 10_000 }, async t => {
  const { usage, record, file, totals } = setup(t, 20)
  const other = new DatabaseSync(file)
  t.after(() => other.close())
  other.exec("BEGIN IMMEDIATE")
  const waits = Array.from({ length: 5 }, () => {
    record(20)
    const started = performance.now()
    assert.throws(() => usage.flush(), { errcode: 5 })
    return performance.now() - started
  })
  // The fastest of five, so a busy computer cannot fail this. Waiting on the lock would slow down all of them.
  assert.ok(Math.min(...waits) < 10, `took ${waits} ms`)
  // The timer also fails while the lock is held, and keeps the counters.
  await sleep(100)
  assert.deepEqual(totals()[0], [null, null, null, null])
  other.exec("COMMIT")
  while (totals()[0][0] === null) await sleep(10)
  assert.deepEqual(totals(), expected(100))
  await sleep(60)
  assert.deepEqual(totals(), expected(100))
})

test("close waits for another writer and saves every buffered counter", { timeout: 10_000 }, async t => {
  const { usage, record, file, totals } = setup(t, 60_000)
  record(100)
  // Longer than the one second the connection opens with.
  await lockFor(t, file, 1350)
  usage.close()
  assert.deepEqual(totals(), expected(100))
})

test("close gives up after its limit without throwing or damaging the file", { timeout: 15_000 }, async t => {
  const { usage, record, file, totals } = setup(t, 60_000)
  record(100)
  usage.flush()
  record(20)
  const write = t.mock.method(process.stderr, "write", () => true)
  const { exited } = await lockFor(t, file, 4000)
  const started = performance.now()
  usage.close()
  const ms = performance.now() - started
  write.mock.restore()
  assert.ok(ms > 1500 && ms < 3500, `took ${ms} ms`)
  assert.deepEqual(write.mock.calls.map(call => call.arguments[0]), ['{"event":"usage_error","code":"SQLITE_BUSY"}\n'])
  await exited
  assert.deepEqual(totals(), expected(100))
  const db = new DatabaseSync(file)
  assert.equal(db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok")
  db.close()
})
