import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain ESM without types
import { shareUsage } from "../cli/src/share-usage.mjs"

const row = (day: string, kind: string, name: string, calls = 1, server = "") =>
  ({ day, kind, name, server, calls, errors: 0, timed: calls, durationMs: calls * 10 })

function setup(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "everyplace-share-"))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const bodies: any[] = []
  return { data, bodies, send: async (body: unknown) => { bodies.push(body); return { stored: true } } }
}

test("sends one body per day without the day in rows or extra fields", async (t) => {
  const { data, bodies, send } = setup(t)
  const secret = { ...row("2026-12-01", "tool", "Read"), path: "/home/me/secret" }
  await shareUsage(data, "m1", [secret, row("2026-12-02", "session", "claude")], send)
  assert.equal(bodies.length, 2)
  assert.deepEqual(Object.keys(bodies[0]).sort(), ["day", "rows", "updatedAt"])
  assert.deepEqual(Object.keys(bodies[0].rows[0]).sort(), ["calls", "durationMs", "errors", "kind", "name", "server", "timed"])
  assert.ok(!JSON.stringify(bodies).includes("secret"))
})

test("a failed cache replacement leaves no temporary files and preserves neighboring files", async t => {
  const { data, send } = setup(t)
  const cache = join(data, "usage-shared.json")
  const sibling = `${cache}.${process.pid}.tmp`
  const share = () => shareUsage(data, "m1", [row("2026-12-01", "tool", "Read")], send)
  mkdirSync(cache)
  await assert.rejects(share())
  assert.deepEqual(readdirSync(data), ["usage-shared.json"])
  rmSync(cache, { recursive: true })
  writeFileSync(sibling, "unrelated")
  await share()
  assert.equal(readFileSync(sibling, "utf8"), "unrelated")
})

test("skips unchanged days across restarts and resends changed ones", async (t) => {
  const { data, bodies, send } = setup(t)
  const summary = [row("2026-12-01", "tool", "Read"), row("2026-12-02", "tool", "Read")]
  await shareUsage(data, "m1", summary, send)
  await shareUsage(data, "m1", summary, send)
  assert.equal(bodies.length, 2)
  await shareUsage(data, "m1", [summary[0], row("2026-12-02", "tool", "Read", 5)], send)
  assert.deepEqual(bodies.slice(2).map((b) => b.day), ["2026-12-02"])
})

test("keeps backfilled hashes across shorter uploads until they age out", async (t) => {
  const { data, bodies, send } = setup(t)
  const now = Date.parse("2026-12-01T12:00:00Z")
  const old = row("2026-09-03", "tool", "Read")
  const backfilled = row("2026-10-01", "tool", "Read")
  const recent = row("2026-12-01", "tool", "Read")
  await shareUsage(data, "m1", [old, backfilled, recent], send, now)
  await shareUsage(data, "m1", [recent], send, now + 86_400_000)
  await shareUsage(data, "m1", [backfilled, recent], send, now + 86_400_000)
  assert.deepEqual(bodies.map(body => body.day), [old.day, backfilled.day, recent.day])
  const cache = JSON.parse(readFileSync(join(data, "usage-shared.json"), "utf8"))
  assert.deepEqual(Object.keys(Object.values(cache.machines)[0] as object).sort(), [backfilled.day, recent.day])
})

test("failed sends retry, propagate, and keep the days that succeeded", async (t) => {
  const { data, bodies, send } = setup(t)
  const summary = [row("2026-12-01", "tool", "Read"), row("2026-12-02", "tool", "Read")]
  const flaky = async (body: any) => {
    if (body.day === "2026-12-02") throw new Error("offline")
    return send(body)
  }
  await assert.rejects(shareUsage(data, "m1", summary, flaky), /offline/)
  await shareUsage(data, "m1", summary, send)
  assert.deepEqual(bodies.map((b) => b.day), ["2026-12-01", "2026-12-02"])
})

test("retries a changed snapshot that the server did not store", async (t) => {
  const { data, bodies, send } = setup(t)
  const day = "2026-12-01"
  await shareUsage(data, "m1", [row(day, "tool", "Read")], send)
  const changed = [row(day, "tool", "Read", 2)]
  await assert.rejects(shareUsage(data, "m1", changed, async () => ({ stored: false })), /did not store/)
  await shareUsage(data, "m1", changed, send)
  assert.deepEqual(bodies.map(b => b.rows[0].calls), [1, 2])
})

test("normalizes redaction masks in previously collected labels before sending", async (t) => {
  const { data, bodies, send } = setup(t)
  const day = "2026-12-01"
  await shareUsage(data, "m1", [row(day, "mcp", "AKIA***", 1, "AKIA***"), row(day, "mcp", "other", 1, "other")], send)
  assert.deepEqual(bodies[0].rows, [{ kind: "mcp", name: "other", server: "other", calls: 2, errors: 0, timed: 2, durationMs: 20 }])
})

test("keeps paired computers isolated and stores no raw names", async (t) => {
  const { data, bodies, send } = setup(t)
  const summary = [row("2026-12-01", "mcp", "very-private-tool", 2, "private-server")]
  await shareUsage(data, "machine-a", summary, send)
  await shareUsage(data, "machine-b", summary, send)
  assert.equal(bodies.length, 2)
  const file = join(data, "usage-shared.json")
  const text = readFileSync(file, "utf8")
  for (const raw of ["very-private-tool", "private-server", "machine-a", "machine-b"]) assert.ok(!text.includes(raw))
  assert.equal(statSync(file).mode & 0o777, 0o600)
})

test("bounds a day to 256 rows, keeping sessions and totals", async (t) => {
  const { data, bodies, send } = setup(t)
  const summary = [row("2026-12-01", "session", "codex", 3)]
  for (let i = 0; i < 300; i++) summary.push(row("2026-12-01", "tool", `tool-${i}`, i + 1))
  for (let i = 0; i < 300; i++) summary.push(row("2026-12-01", "mcp", `m-${i}`, 1, `srv-${i % 7}`))
  await shareUsage(data, "m1", summary, send)
  const rows = bodies[0].rows
  assert.ok(rows.length <= 256)
  assert.ok(rows.some((r: any) => r.kind === "session" && r.name === "codex"))
  assert.ok(rows.some((r: any) => r.kind === "mcp" && r.name === "Other" && r.server === "Other"))
  assert.ok(rows.some((r: any) => r.kind === "tool" && r.name === "Other" && r.server === ""))
  for (const field of ["calls", "errors", "timed", "durationMs"]) {
    const total = (list: any[]) => list.reduce((sum, r) => sum + r[field], 0)
    assert.equal(total(rows), total(summary))
  }
  assert.equal(new Set(rows.map((r: any) => `${r.kind}${r.server}${r.name}`)).size, rows.length)
})

test("parallel uploads stop scheduling on 401 and persist confirmed days on partial failures", async (t) => {
  const { data } = setup(t)
  const summary = Array.from({ length: 12 }, (_, i) => row(`2026-11-${String(i + 1).padStart(2, "0")}`, "tool", "Read", i + 1))
  let calls = 0
  await assert.rejects(shareUsage(data, "m1", summary, async () => {
    calls++
    await new Promise(resolve => setTimeout(resolve, 10))
    const err = Object.assign(new Error("Unauthorized"), { status: 401 })
    throw err
  }), { status: 401 })
  assert.ok(calls <= 5, `expected bounded workers to stop scheduling on 401, got ${calls} calls`)

  const retried: string[] = []
  await assert.rejects(shareUsage(data, "m1", summary, async (body: any) => {
    await new Promise(resolve => setTimeout(resolve, 5))
    if (body.day === "2026-11-04" || body.day === "2026-11-09") throw new Error("transient")
    return { stored: true }
  }), /transient/)
  await shareUsage(data, "m1", summary, async (body: any) => {
    retried.push(body.day)
    return { stored: true }
  })
  assert.deepEqual(retried.sort(), ["2026-11-04", "2026-11-09"])
})

test("a 401 keeps the days the server confirmed, so the retry sends only the rest", async (t) => {
  const { data, bodies, send } = setup(t)
  const now = Date.parse("2027-01-01T10:00:00Z")
  const days = Array.from({ length: 90 }, (_, i) => new Date(now - (89 - i) * 86_400_000).toISOString().slice(0, 10))
  const summary = days.map((day, i) => row(day, "tool", "Read", i + 1))
  const revoked = Object.assign(new Error("Unauthorized"), { status: 401 })
  await assert.rejects(shareUsage(data, "m1", summary, async (body: any) => {
    if (body.day === days.at(-1)) throw revoked
    return send(body)
  }, now), revoked)
  assert.equal(bodies.length, 89)
  await shareUsage(data, "m1", summary, send, now)
  assert.deepEqual(bodies.slice(89).map(body => body.day), [days.at(-1)])
  await shareUsage(data, "m1", summary, send, now)
  assert.equal(bodies.length, 90)
})

test("a 401 is reported even when the confirmed days cannot be saved", async (t) => {
  const { data } = setup(t)
  mkdirSync(join(data, "usage-shared.json"))
  const summary = [row("2026-12-01", "tool", "Read"), row("2026-12-02", "tool", "Read")]
  await assert.rejects(shareUsage(data, "m1", summary, async (body: any) => {
    if (body.day === "2026-12-02") throw Object.assign(new Error("Unauthorized"), { status: 401 })
    return { stored: true }
  }), { status: 401 })
})
