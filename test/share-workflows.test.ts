import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain ESM without types
import { shareWorkflows } from "../cli/src/share-workflows.mjs"

const now = Date.parse("2026-12-10T12:00Z")
const day = "2026-12-10"
const row = {
  source: "executor", intent: "publish", actor: "agent", server: "docs", tool: "publish",
  runs: 1, attempts: 2, failures: 1, failedRuns: 1, recoveredRuns: 1, unknown: 0, skipped: 0, repeatedRuns: 1,
  confirmed: 1, pending: 0, unattributed: 0, emptySearches: 0, toolErrors: 1, transportErrors: 0, durationMs: 200,
}

function setup(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workflows-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const sent: unknown[] = []
  const send = async (body: unknown) => { sent.push(body); return { stored: true } }
  return { data, sent, send }
}

test("only complete days leave the device, with no private fields, and a complete empty day retracts the last row", async t => {
  const { data, sent, send } = setup(t)
  const days = [{ day, complete: true, rows: [{ ...row, prompt: "private" }] }]
  await shareWorkflows(data, "laptop", () => days, send, now)
  await shareWorkflows(data, "laptop", () => days, send, now + 1)
  await shareWorkflows(data, "laptop", () => [], send, now + 2)
  await shareWorkflows(data, "laptop", () => [{ day, complete: false, rows: [] }], send, now + 3)
  const empty = [{ day, complete: true, rows: [] }]
  await assert.rejects(shareWorkflows(data, "laptop", () => empty, async () => ({ stored: false }), now + 4))
  await shareWorkflows(data, "laptop", () => empty, send, now + 5)
  await shareWorkflows(data, "laptop", () => empty, send, now + 6)
  assert.deepEqual(sent, [
    { day, updatedAt: now, workflows: { version: 1, rows: [row] } },
    { day, updatedAt: now + 5, workflows: { version: 1, rows: [] } },
  ])
  await shareWorkflows(data, "desktop", () => empty, send, now + 7)
  assert.equal(sent.length, 3)
  assert.doesNotMatch(readFileSync(join(data, "workflows-shared.db"), "utf8"), /private|desktop|laptop|docs|publish/)
})

test("30 successful uploads are confirmed in one commit after the last response", async t => {
  const { data, sent, send } = setup(t)
  const days = Array.from({ length: 30 }, (_, i) => ({
    day: new Date(now - i * 86_400_000).toISOString().slice(0, 10), complete: true, rows: [row],
  }))
  // SQLite increments the file change counter once per commit in rollback journal mode.
  const commits = () => readFileSync(join(data, "workflows-shared.db")).readUInt32BE(24)
  let reserved = 0
  await shareWorkflows(data, "laptop", () => days, async (body: unknown) => {
    if (!sent.length) reserved = commits()
    assert.equal(commits(), reserved)
    return send(body)
  }, now)
  assert.equal(commits(), reserved + 1)
  await shareWorkflows(data, "laptop", () => days, send, now + 1)
  assert.equal(sent.length, 30)
})

test("one request reports all 90 empty days, whose acknowledgment survives a restart", async t => {
  const { data, sent, send } = setup(t)
  const empty = Array.from({ length: 90 }, (_, i) => ({
    day: new Date(now - i * 86_400_000).toISOString().slice(0, 10), complete: true, rows: [],
  }))
  await shareWorkflows(data, "laptop", () => empty, send, now)
  await shareWorkflows(data, "laptop", () => empty, send, now + 1)
  const dates = empty.map(d => d.day).sort()
  assert.deepEqual(sent, [{ day: dates[0], emptyDays: dates.slice(1), updatedAt: now, workflows: { version: 1, rows: [] } }])
})

test("unsafe names, counters and unbounded days fail locally before any data is posted", async t => {
  const { data, sent, send } = setup(t)
  for (const rows of [[{ ...row, actor: "private" }], [{ ...row, server: "ghp_private" }], [{ ...row, attempts: "raw" }],
    Array.from({ length: 513 }, (_, i) => ({ ...row, tool: "tool" + i }))]) {
    await assert.rejects(shareWorkflows(data, "laptop", () => [{ day, complete: true, rows }], send, now))
  }
  assert.deepEqual(sent, [])
})

test("a clear outruns an in-flight upload even within one millisecond and survives a late acknowledgement", async t => {
  const { data } = setup(t)
  const sent: number[] = []
  let remote = { updatedAt: 0, count: 0 }
  const store = async ({ updatedAt, workflows }: { updatedAt: number, workflows: { rows: unknown[] } }) => {
    sent.push(workflows.rows.length)
    if (updatedAt <= remote.updatedAt) return { stored: false }
    remote = { updatedAt, count: workflows.rows.length }
    return { stored: true }
  }
  const empty = [{ day, complete: true, rows: [] }]
  await shareWorkflows(data, "laptop", () => empty, store, now - 1)
  const ack = Promise.withResolvers<void>()
  const pending = shareWorkflows(data, "laptop", () => [{ day, complete: true, rows: [row] }], async (body: Parameters<typeof store>[0]) => {
    const response = await store(body)
    await ack.promise
    return response
  }, now)
  await shareWorkflows(data, "laptop", () => empty, store, now)
  ack.resolve()
  await pending
  assert.equal(remote.count, 0)
  await shareWorkflows(data, "laptop", () => empty, store, now)
  assert.deepEqual(sent, [0, 1, 0])
})

test("a lost response leaves the original empty day eligible for retraction after restart", async t => {
  const { data, sent, send } = setup(t)
  const empty = () => [{ day, complete: true, rows: [] }]
  await shareWorkflows(data, "laptop", empty, send, now)
  await assert.rejects(shareWorkflows(data, "laptop", () => [{ day, complete: true, rows: [row] }], async () => {
    throw new Error("Lost response")
  }, now), /Lost response/)
  await shareWorkflows(data, "laptop", empty, send, now)
  assert.deepEqual(sent, [now, now + 2].map(updatedAt => ({ day, updatedAt, workflows: { version: 1, rows: [] } })))
})

test("parallel workflow uploads stop scheduling on 401, persist confirmed days, and skip no-op writes", async t => {
  const { data } = setup(t)
  const days = Array.from({ length: 10 }, (_, i) => ({
    day: `2026-12-${String(i + 1).padStart(2, "0")}`,
    complete: true,
    rows: [{ ...row, runs: i + 1 }],
  }))
  const calls: string[] = []
  await assert.rejects(shareWorkflows(data, "laptop", () => days, async ({ day }: { day: string }) => {
    calls.push(day)
    if (day === days[0]!.day) throw Object.assign(new Error("Unauthorized"), { status: 401 })
    return { stored: true }
  }, now), { status: 401 })
  assert.equal(calls.length, 5)

  const pending: string[] = []
  await assert.rejects(shareWorkflows(data, "laptop", () => days, async (body: any) => {
    pending.push(body.day)
    if (body.day === "2026-12-01" || body.day === "2026-12-08") throw new Error("offline")
    return { stored: true }
  }, now + 1), /offline/)
  assert.deepEqual(pending, days.map(d => d.day).filter(day => !calls.slice(1).includes(day)))
  const retried: string[] = []
  await shareWorkflows(data, "laptop", () => days, async (body: any) => {
    retried.push(body.day)
    return { stored: true }
  }, now + 2)
  assert.deepEqual(retried.sort(), ["2026-12-01", "2026-12-08"])

  // Unchanged re-run leaves the shared database unchanged.
  const { statSync } = await import("node:fs")
  const dbPath = join(data, "workflows-shared.db")
  const before = statSync(dbPath, { bigint: true })
  await shareWorkflows(data, "laptop", () => days, async () => {
    throw new Error("should not send")
  }, now + 3)
  const after = statSync(dbPath, { bigint: true })
  assert.equal(after.mtimeNs, before.mtimeNs)
  assert.equal(after.ctimeNs, before.ctimeNs)
})

test("an initialized workflow scan holds the reservation lock until its revision is reserved", async t => {
  const { DatabaseSync } = await import("node:sqlite")
  const { data, send } = setup(t)
  await shareWorkflows(data, "laptop", () => [], send, now)
  const other = new DatabaseSync(join(data, "workflows-shared.db"))
  try {
    await shareWorkflows(data, "laptop", () => {
      assert.throws(() => other.exec("BEGIN IMMEDIATE"), /locked/)
      return [{ day, complete: true, rows: [row] }]
    }, async (body: unknown) => {
      other.exec("BEGIN IMMEDIATE; ROLLBACK")
      return send(body)
    }, now + 1)
  } finally {
    other.close()
  }
})
