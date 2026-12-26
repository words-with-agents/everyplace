import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { startLink } from "../cli/src/link.mjs"
import { historyMethods } from "../cli/src/link-history.mjs"
import { compact, openHistory, readEvents, readHistory, recordReport } from "../cli/src/teleproxy-history.mjs"
import { SITE, fixtures, freePort, pairDevice } from "./link-fixtures.mjs"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.UTC(2026, 11, 1, 10, 5)
const ID = "a".repeat(32)
const account = (patch = {}) => ({
  id: ID, name: "work", provider: "codex", state: "ready", checkedAt: T0, session: { left: 80, renews: T0 + 3 * HOUR },
  week: { left: 50, renews: T0 + 3 * DAY }, models: [], plan: "plus", credits: 1, creditKind: "Weekly", creditExpiries: [T0 + 5 * DAY], eligible: false, activity: [], ...patch,
})
const folder = t => {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-history-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const kinds = db => readEvents(db).toReversed().map(e => e.kind)

test("records one row per hour and an event for each change in credits", (t) => {
  const dir = folder(t)
  const db = openHistory(dir)
  t.after(() => db.close())
  assert.equal(statSync(join(dir, "teleproxy-history.sqlite")).mode & 0o777, 0o600)
  recordReport(db, [account()], { now: T0 })
  recordReport(db, [account({ week: { left: 45, renews: T0 + 3 * DAY } })], { now: T0 + 10 * 60_000 })
  assert.deepEqual(readHistory(db, { resolution: "hour" }).map(r => [r.at, r.week]), [[Math.floor(T0 / HOUR) * HOUR, 45]])
  assert.deepEqual(readEvents(db), [])

  recordReport(db, [account({ credits: 0, creditExpiries: [] })], { now: T0 + HOUR, resetAccount: ID })
  recordReport(db, [account({ credits: 2, creditExpiries: [T0 + 9 * DAY, T0 + 12 * DAY] })], { now: T0 + 2 * HOUR })
  recordReport(db, [account({ credits: 1, creditExpiries: [T0 + 12 * DAY] })], { now: T0 + 9 * DAY + HOUR })
  assert.deepEqual(readEvents(db).toReversed().map(e => [e.kind, e.source, e.creditKind]), [
    ["credit_spent", "everyplace", "Weekly"], ["credit_granted", "observed", "Weekly"], ["credit_granted", "observed", "Weekly"], ["credit_expired", "observed", "Weekly"],
  ])
  assert.equal(readEvents(db).find(e => e.kind === "credit_granted").expiresAt, T0 + 12 * DAY)
})

test("notes early window resets, state and plan changes, and pages events", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  recordReport(db, [account({ week: { left: 5, renews: T0 + 3 * DAY } })], { now: T0 })
  recordReport(db, [account({ week: { left: 100, renews: T0 + 7 * DAY }, session: { left: 70, renews: T0 + 3 * HOUR }, state: "unavailable", plan: "promax" })], { now: T0 + HOUR })
  assert.deepEqual(kinds(db), ["window_reset", "state_changed", "plan_changed"])
  assert.equal(readEvents(db, { limit: 1 }).length, 1)
  assert.equal(readEvents(db, { before: T0 }).length, 0)
  assert.equal(readEvents(db, { account: "b".repeat(32) }).length, 0)
  // A window that renews on time is not an event.
  recordReport(db, [account({ week: { left: 100, renews: T0 + 14 * DAY }, session: { left: 100, renews: T0 + 9 * HOUR }, state: "unavailable", plan: "promax" })], { now: T0 + 4 * HOUR })
  assert.equal(readEvents(db).length, 3)
})

test("folds hourly rows older than 90 days into days and keeps events", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const old = Math.floor(T0 / DAY) * DAY
  recordReport(db, [account({ session: { left: 80, renews: null }, credits: 1 })], { now: old + HOUR })
  recordReport(db, [account({ session: { left: 20, renews: null }, credits: 0, creditExpiries: [] })], { now: old + 5 * HOUR })
  recordReport(db, [account({ session: { left: 60, renews: null }, credits: 0, creditExpiries: [] })], { now: old + 9 * HOUR })
  const now = old + 100 * DAY
  recordReport(db, [account({ session: { left: 90, renews: null }, credits: 0, creditExpiries: [] })], { now })
  assert.equal(db.prepare("SELECT count(*) AS n FROM snapshots").get().n, 1)
  const [day] = readHistory(db, { resolution: "day", to: old + DAY })
  assert.deepEqual([day.at, day.session, day.sessionMin], [old, 60, 20])
  assert.equal(readEvents(db).length, 1)
  compact(db, now + 800 * DAY)
  assert.equal(readHistory(db, { resolution: "day", from: 0, to: now }).length, 0)
})

test("daily pages finish each day before sorting accounts and applying the cursor", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const old = Math.floor(T0 / DAY) * DAY
  const now = old + 100 * DAY
  const other = "b".repeat(32)
  recordReport(db, [account(), account({ id: other })], { now: old })
  recordReport(db, [account()], { now: old + DAY })
  recordReport(db, [account({ id: other })], { now })
  recordReport(db, [account({ session: { left: 5, renews: null } })], { now: now + HOUR })
  recordReport(db, [account({ session: { left: 72, renews: null } }), account({ id: other, session: null })], { now: now + 23 * HOUR })
  recordReport(db, [account()], { now: now + DAY })
  const params = { resolution: "day", to: now + DAY, limit: 1 }
  const rows = []
  for (let i = 0; i < 7; i++) {
    const [row] = readHistory(db, { ...params, after: rows.at(-1)?.at, afterAccount: rows.at(-1)?.account })
    if (!row) break
    rows.push(row)
  }
  assert.deepEqual(rows.map(r => [r.at, r.account, r.session, r.sessionMin]), [
    [old, ID, 80, 80], [old, other, 80, 80], [old + DAY, ID, 80, 80],
    [now, ID, 72, 5], [now, other, null, 80], [now + DAY, ID, 80, 80],
  ])
  assert.deepEqual(readHistory(db, { ...params, after: now + HOUR }), rows.slice(-1))
  const [partial] = readHistory(db, { ...params, account: ID, from: now + 2 * HOUR, to: now + 23 * HOUR })
  assert.deepEqual([partial.at, partial.sessionMin], [now, 72])
})

test("a standard read pairing can read both Teleproxy histories without a hosted report", async (t) => {
  const root = folder(t)
  const { env, where } = fixtures(root)
  const db = openHistory(where.data)
  recordReport(db, [account()], { now: T0 })
  recordReport(db, [account({ credits: 0, creditExpiries: [] })], { now: T0 + HOUR })
  db.close()
  const served = await startLink({ where, env, siteOrigin: SITE, logger: { info() {}, warn() {} }, port: await freePort(), tailscale: false })
  t.after(() => served.close())
  const reader = (await pairDevice(env, "reader")).open()
  t.after(() => reader.close())
  const read = (name, params = {}) => reader.request("history.read", { reader: name, ...params })
  assert.equal((await read("teleproxy.history", { resolution: "hour", to: T0 + HOUR })).rows.length, 2)
  assert.deepEqual((await read("teleproxy.events")).rows.map(e => e.kind), ["credit_spent"])
  await assert.rejects(read("teleproxy.history", { account: "../x" }), { code: "host:invalid_params" })
  await assert.rejects(read("teleproxy.history", { resolution: "minute" }), { code: "host:invalid_params" })
})

test("small Teleproxy pages give a cursor only when another row exists", (t) => {
  const data = folder(t)
  const db = openHistory(data)
  t.after(() => db.close())
  recordReport(db, [account({ credits: 0, creditExpiries: [] })], { now: T0 })
  recordReport(db, [account({ credits: 2, creditExpiries: [] })], { now: T0 + HOUR })
  const read = historyMethods({ where: { data } })["history.read"]
  for (const [reader, rows] of [["teleproxy.history", readHistory(db, { to: T0 + HOUR })], ["teleproxy.events", readEvents(db)]]) {
    const params = { reader, limit: 1, to: T0 + HOUR }
    const first = read.run(params)
    assert.ok(first.nextCursor, reader)
    assert.equal(first.truncated, false)
    const last = read.run({ ...params, ...first.nextCursor })
    assert.deepEqual([first.rows, last.rows], [[rows[0]], [rows[1]]])
    assert.equal(last.nextCursor, undefined)
  }
})

test("event pages resume at the shared row cap within the same timestamp", (t) => {
  const data = folder(t)
  const db = openHistory(data)
  t.after(() => db.close())
  const accounts = Array.from({ length: 70 }, (_, i) => account({ id: String(i).padStart(32, "0"), credits: 0, creditExpiries: [] }))
  recordReport(db, accounts, { now: T0 })
  recordReport(db, accounts.map(a => ({ ...a, credits: 3 })), { now: T0 + HOUR })
  const read = historyMethods({ where: { data } })["history.read"]
  const params = { reader: "teleproxy.events", limit: 500 }
  const first = read.run(params)
  assert.equal(first.rows.length, 200)
  const second = read.run({ ...params, ...first.nextCursor })
  assert.equal(second.rows.length, 10)
  assert.deepEqual([...first.rows, ...second.rows], readEvents(db, { limit: 500 }))
})

test("unknown balances preserve the last known credits across pauses", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const paused = account({ state: "paused", credits: null, creditKind: null, creditExpiries: [] })
  const two = account({ credits: 2, creditExpiries: [T0 + DAY, T0 + 5 * DAY] })
  for (const [i, row] of [paused, two, paused, two, paused, account()].entries())
    recordReport(db, [row], { now: T0 + i * HOUR })
  assert.deepEqual(readHistory(db, { to: T0 + 6 * HOUR }).map(r => r.credits), [null, 2, null, 2, null, 1])
  assert.deepEqual(kinds(db), ["state_changed", "state_changed", "state_changed", "state_changed", "credit_spent", "state_changed"])
})

test("replacement credits and concurrent spends keep their own attribution and cursor", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const other = "b".repeat(32)
  recordReport(db, [account({ creditExpiries: [T0 + 8 * DAY] }), account({ id: other })], { now: T0 })
  recordReport(db, [account({ credits: 0, creditExpiries: [] }), account({ id: other, creditExpiries: [T0 + 9 * DAY] })], { now: T0 + 6 * DAY, resetAccount: ID })
  assert.deepEqual(readEvents(db).map(e => [e.kind, e.source]), [["credit_granted", "observed"], ["credit_expired", "observed"], ["credit_spent", "everyplace"]])
  const [first] = readEvents(db, { limit: 1 })
  assert.deepEqual(readEvents(db, { before: first.at, beforeId: first.id }), readEvents(db).slice(1))
  const [row] = readHistory(db, { limit: 1, to: T0 })
  assert.equal(readHistory(db, { after: row.at, afterAccount: row.account, to: T0 })[0].account, other)
})

test("hourly pages respect both the start of the range and the account cursor", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const other = "b".repeat(32)
  const hour = Math.floor(T0 / HOUR) * HOUR
  for (const now of [hour, hour + HOUR, hour + 2 * HOUR])
    recordReport(db, [account(), account({ id: other })], { now })
  const page = { from: hour + HOUR, to: hour + 2 * HOUR, afterAccount: ID, limit: 1 }
  const [first] = readHistory(db, { ...page, after: hour })
  assert.deepEqual([first.at, first.account], [hour + HOUR, ID])
  const [second] = readHistory(db, { ...page, after: first.at })
  assert.deepEqual([second.at, second.account], [first.at, other])
  assert.equal(readHistory(db, { ...page, after: first.at, account: ID })[0].at, hour + 2 * HOUR)
})

test("the all-account chart pages through thirty days without skipping accounts in the same hour", (t) => {
  const data = folder(t)
  const db = openHistory(data)
  t.after(() => db.close())
  const accounts = Array.from({ length: 7 }, (_, i) => account({ id: String(i).repeat(32) }))
  for (let i = 0; i < 720; i++) recordReport(db, accounts, { now: T0 + i * HOUR })
  const history = historyMethods({ where: { data } })["history.read"]
  const rows = []
  let cursor
  do {
    const page = history.run({ reader: "teleproxy.history", to: T0 + 30 * DAY, ...cursor })
    assert.ok(page.rows.length <= 200)
    rows.push(...page.rows)
    cursor = page.nextCursor
  } while (cursor && rows.length <= 5040)
  assert.equal(rows.length, 5040)
  assert.equal(new Set(rows.map(r => [r.at, r.account].join("/"))).size, 5040)
})

test("read-only history handles set busy_timeout and daily queries use the daily_day index", (t) => {
  const dir = folder(t)
  const writer = openHistory(dir)
  t.after(() => writer.close())
  const old = Math.floor(T0 / DAY) * DAY
  recordReport(writer, [account()], { now: old })
  recordReport(writer, [account()], { now: old + 100 * DAY })

  const reader = openHistory(dir, { create: false })
  t.after(() => reader.close())
  assert.equal(reader.prepare("PRAGMA busy_timeout").get().timeout, 5000)

  const plan = reader.prepare(`EXPLAIN QUERY PLAN SELECT * FROM daily WHERE day >= ? AND day <= ?
    AND (day, account_id) > (?, ?) ORDER BY day, account_id LIMIT ?`).all(0, old + DAY, -1, "", 200).map(r => r.detail).join(" | ")
  assert.match(plan, /SEARCH daily USING INDEX daily_day/)
  assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/)
})

test("daily pages skip snapshot rollup when daily rows fill the page strictly before the first snapshot, and preserve overlap parity", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const baseDay = Math.floor(T0 / DAY) * DAY
  const acctA = "a".repeat(32)
  const acctB = "b".repeat(32)
  const acctC = "c".repeat(32)

  const insDaily = db.prepare("INSERT INTO daily VALUES (?, ?, 'codex', ?, 20, 30, NULL, 60, 70, NULL, 'pro', 1, 'Weekly')")
  for (let d = 0; d < 4; d++) {
    for (const id of [acctA, acctB, acctC]) insDaily.run(id, baseDay + d * DAY, id.slice(0, 4))
  }
  const snapDay = baseDay + 10 * DAY
  const insSnap = db.prepare("INSERT INTO snapshots VALUES (?, ?, 'codex', ?, 'ready', 50, NULL, 60, NULL, NULL, 'pro', 1, 'Weekly', NULL)")
  for (let h = 0; h < 72; h++) {
    for (const id of [acctA, acctB, acctC]) insSnap.run(id, snapDay + h * HOUR, id.slice(0, 4))
  }

  let snapIterRows = 0
  const origPrepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    const stmt = origPrepare(sql)
    if (sql.includes("FROM snapshots")) {
      const origIter = stmt.iterate.bind(stmt)
      stmt.iterate = (...args) => {
        const gen = origIter(...args)
        return (function* () {
          for (const row of gen) {
            snapIterRows++
            yield row
          }
        })()
      }
    }
    return stmt
  }

  const page = readHistory(db, { from: 0, to: snapDay + 3 * DAY, resolution: "day", limit: 6 })
  assert.equal(page.length, 6)
  assert.equal(snapIterRows, 0)

  const single = readHistory(db, { account: acctB, from: 0, to: snapDay + 3 * DAY, resolution: "day", limit: 2 })
  assert.deepEqual(single.map(r => [r.at, r.account]), [[baseDay, acctB], [baseDay + DAY, acctB]])
  assert.equal(snapIterRows, 0)

  // Boundary overlap: daily has (overlapDay, acctB) while snapshots has (overlapDay + 1h, acctA).
  // The snapshot timestamp is > overlapDay, yet falls on the same UTC day and must sort before acctB.
  const overlapDay = baseDay + 4 * DAY
  insDaily.run(acctB, overlapDay, "bbbb")
  insSnap.run(acctA, overlapDay + HOUR, "aaaa")
  db.prepare = origPrepare

  const overlapPage = readHistory(db, {
    from: 0,
    to: snapDay + 3 * DAY,
    resolution: "day",
    after: baseDay + 3 * DAY,
    afterAccount: acctB,
    limit: 2,
  })
  assert.deepEqual(overlapPage.map(r => [r.at, r.account]), [
    [baseDay + 3 * DAY, acctC],
    [overlapDay, acctA],
  ])
  const afterOverlap = readHistory(db, {
    from: 0,
    to: snapDay + 3 * DAY,
    resolution: "day",
    after: overlapDay,
    afterAccount: acctA,
    limit: 2,
  })
  assert.deepEqual(afterOverlap.map(r => [r.at, r.account]), [
    [overlapDay, acctB],
    [snapDay, acctA],
  ])

  // Empty snapshots table still returns full daily pages cleanly.
  db.exec("DELETE FROM snapshots")
  assert.equal(readHistory(db, { from: 0, to: snapDay + 3 * DAY, resolution: "day", limit: 6 }).length, 6)
})
