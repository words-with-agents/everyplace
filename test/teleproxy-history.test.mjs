import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { startLink } from "../cli/src/link.mjs"
import { historyMethods } from "../cli/src/link-history.mjs"
import { compact, openHistory, readEvents, readHistory, readSeries, recordReport } from "../cli/src/teleproxy-history.mjs"
import { SITE, fixtures, pairDevice } from "./link-fixtures.mjs"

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

test("a failed quota read keeps the last known plan, and a real upgrade is still an event", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const failed = { state: "unavailable", plan: undefined, session: null, week: null, credits: null }
  const reports = [{}, failed, { ...failed, plan: null }, {}, failed, { plan: "pro" }]
  for (const [hours, patch] of reports.entries()) recordReport(db, [account(patch)], { now: T0 + hours * HOUR })
  const plans = readEvents(db).filter(e => e.kind === "plan_changed")
  assert.deepEqual(plans.map(e => e.at), [T0 + 5 * HOUR])
  // The hourly rows still say that the plan was unknown.
  assert.deepEqual(readHistory(db, { to: T0 + DAY }).map(r => r.plan), ["plus", null, null, "plus", null, "pro"])
  // The first plan an account reports is not a change.
  const other = "b".repeat(32)
  recordReport(db, [account({ id: other, ...failed })], { now: T0 })
  recordReport(db, [account({ id: other })], { now: T0 + HOUR })
  assert.deepEqual(readEvents(db, { account: other }).map(e => e.kind), ["state_changed"])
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
  const served = await startLink({ where, env, siteOrigin: SITE, logger: { info() {}, warn() {} }, port: 0, tailscale: false })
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
  assert.equal(reader.prepare("PRAGMA temp_store").get().temp_store, 2)
  assert.equal(writer.prepare("PRAGMA temp_store").get().temp_store, 2)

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

  let snapRollupCalls = 0
  const origPrepare = db.prepare.bind(db)
  db.prepare = (sql) => {
    const stmt = origPrepare(sql)
    if (sql.includes("FROM snapshots") && sql.includes("GROUP BY")) {
      const origAll = stmt.all.bind(stmt)
      stmt.all = (...args) => {
        snapRollupCalls++
        return origAll(...args)
      }
      const origIter = stmt.iterate.bind(stmt)
      stmt.iterate = (...args) => {
        snapRollupCalls++
        return origIter(...args)
      }
    }
    return stmt
  }

  const page = readHistory(db, { from: 0, to: snapDay + 3 * DAY, resolution: "day", limit: 6 })
  assert.equal(page.length, 6)
  assert.equal(snapRollupCalls, 0)

  const single = readHistory(db, { account: acctB, from: 0, to: snapDay + 3 * DAY, resolution: "day", limit: 2 })
  assert.deepEqual(single.map(r => [r.at, r.account]), [[baseDay, acctB], [baseDay + DAY, acctB]])
  assert.equal(snapRollupCalls, 0)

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

test("SQL daily rollup and compact match JS reference across NULLs, all-NULL days, tiebreaks, mid-day bounds, and 7d/30d/90d pagination", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const baseDay = Math.floor(T0 / DAY) * DAY
  const accts = ["a".repeat(32), "b".repeat(32), "c".repeat(32), "d".repeat(32)]
  const ins = db.prepare("INSERT INTO snapshots VALUES (?, ?, ?, ?, 'ready', ?, NULL, ?, NULL, ?, ?, ?, ?, NULL)")

  db.exec("BEGIN")
  // Day 0: tricky edge cases — min occurs BEFORE last hour (verifies last-hour columns aren't polluted by min row),
  // all-NULL day, zero values, and trailing NULL on last hour.
  ins.run(accts[0], baseDay + 1 * HOUR, "codex", "a-1", 80, 50, 90, "plus", 2, "Weekly")
  ins.run(accts[0], baseDay + 5 * HOUR, "codex", "a-5", 10, 20, 15, "pro", 0, null)
  ins.run(accts[0], baseDay + 9 * HOUR, "codex", "a-9", 60, 40, null, "promax", 3, "Monthly")
  // All-NULL day for accts[1]
  ins.run(accts[1], baseDay + 2 * HOUR, "claude", "b-2", null, null, null, null, null, null)
  ins.run(accts[1], baseDay + 18 * HOUR, "claude", "b-18", null, null, null, null, null, null)
  // Zero values & trailing NULL for accts[2]
  ins.run(accts[2], baseDay + 3 * HOUR, "antigravity", "c-3", 0, 0, 0, "free", 0, null)
  ins.run(accts[2], baseDay + 22 * HOUR, "antigravity", "c-22", 50, null, 75, "team", 1, "Daily")

  // Days 1..35: multi-account sparse/dense hours for 7d (<20d index), 30d (>=20d PK scan), 90d, and 1-acct PK seek.
  for (let d = 1; d <= 35; d++) {
    for (let ai = 0; ai < accts.length; ai++) {
      if ((d + ai) % 5 === 0) continue
      for (const h of [0, 4, 11, 17, 23]) {
        const s = (d + h + ai) % 7 === 0 ? null : ((d * 13 + h * 7 + ai * 3) % 101)
        const w = (d + h) % 6 === 0 ? null : ((d * 5 + h * 11) % 101)
        const l = ai === 2 ? ((d * 17 + h) % 101) : null
        const plan = h === 23 ? `plan-${d % 3}` : "plus"
        const credits = h === 11 ? null : (d + h) % 4
        ins.run(accts[ai], baseDay + d * DAY + h * HOUR, "codex", `n-${ai}-${h}`, s, w, l, plan, credits, credits ? "Weekly" : null)
      }
    }
  }
  db.exec("COMMIT")

  const leastVal = (a, b) => a === null ? b : b === null ? a : Math.min(a, b)
  const jsReference = ({ account, from = 0, to, after = -1, afterAccount = "", limit = 5000 }) => {
    const start = Math.max(from, after)
    const rows = db.prepare(`SELECT * FROM snapshots WHERE hour >= ? AND hour <= ?${account ? " AND account_id = ?" : ""} ORDER BY hour, account_id`)
      .all(...(account ? [start, to, account] : [start, to]))
    const grouped = new Map()
    for (const row of rows) {
      const day = Math.floor(row.hour / DAY) * DAY
      if (day < after || (day === after && row.account_id <= afterAccount)) continue
      const key = `${day}:${row.account_id}`
      const prev = grouped.get(key)
      grouped.set(key, {
        account: row.account_id,
        at: day,
        session: row.session_left,
        week: row.week_left,
        limit: row.limit_left,
        sessionMin: leastVal(prev?.sessionMin ?? null, row.session_left),
        weekMin: leastVal(prev?.weekMin ?? null, row.week_left),
        limitMin: leastVal(prev?.limitMin ?? null, row.limit_left),
        plan: row.plan,
        credits: row.credits,
        creditKind: row.credit_kind,
      })
    }
    return [...grouped.values()]
      .sort((a, b) => a.at - b.at || a.account.localeCompare(b.account))
      .slice(0, limit)
  }

  // Verify day 0 tricky cases directly.
  const day0 = readHistory(db, { resolution: "day", from: baseDay, to: baseDay + 23 * HOUR })
  assert.deepEqual(day0, [
    { account: accts[0], at: baseDay, session: 60, week: 40, limit: null, sessionMin: 10, weekMin: 20, limitMin: 15, plan: "promax", credits: 3, creditKind: "Monthly" },
    { account: accts[1], at: baseDay, session: null, week: null, limit: null, sessionMin: null, weekMin: null, limitMin: null, plan: null, credits: null, creditKind: null },
    { account: accts[2], at: baseDay, session: 50, week: null, limit: 75, sessionMin: 0, weekMin: 0, limitMin: 0, plan: "team", credits: 1, creditKind: "Daily" },
  ])

  // Check paginated parity across narrow (7d), wide (30d, 90d), single-account, mid-day from, and mid-day after.
  const cases = [
    { label: "7d-all", from: baseDay + 28 * DAY, to: baseDay + 35 * DAY + 23 * HOUR, limit: 5 },
    { label: "30d-all", from: baseDay + 5 * DAY, to: baseDay + 35 * DAY + 23 * HOUR, limit: 11 },
    { label: "90d-all", from: baseDay, to: baseDay + 90 * DAY, limit: 17 },
    { label: "90d-1acct", account: accts[0], from: baseDay, to: baseDay + 90 * DAY, limit: 7 },
    { label: "midday-from", from: baseDay + 6 * HOUR, to: baseDay + 10 * DAY, limit: 4 },
    { label: "midday-after", from: baseDay, to: baseDay + 10 * DAY, after: baseDay + 3 * HOUR, limit: 6 },
  ]
  for (const c of cases) {
    const fullExpected = jsReference({ ...c, limit: 5000 })
    const collected = []
    let after = c.after
    let afterAccount = ""
    while (true) {
      const page = readHistory(db, { resolution: "day", account: c.account, from: c.from, to: c.to, after, afterAccount, limit: c.limit })
      collected.push(...page)
      if (page.length < c.limit) break
      after = page.at(-1).at
      afterAccount = page.at(-1).account
    }
    assert.deepEqual(collected, fullExpected, `pagination parity failed for ${c.label}`)
  }

  // Verify compact() folds all 36 days into daily with exact parity (including provider & name from max(hour)).
  const expectedBeforeCompact = jsReference({ from: baseDay, to: baseDay + 36 * DAY, limit: 5000 })
  compact(db, baseDay + 130 * DAY)
  assert.equal(db.prepare("SELECT count(*) AS n FROM snapshots").get().n, 0)
  assert.deepEqual(readHistory(db, { resolution: "day", from: baseDay, to: baseDay + 36 * DAY }), expectedBeforeCompact)
  const day0RowA = db.prepare("SELECT provider, name FROM daily WHERE account_id = ? AND day = ?").get(accts[0], baseDay)
  assert.deepEqual({ ...day0RowA }, { provider: "codex", name: "a-9" })
})

test("compact prunes only accounts absent from both snapshots and daily using NOT EXISTS PK prefix seeks", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const baseDay = Math.floor(T0 / DAY) * DAY
  const acctSnap = "1".repeat(32)
  const acctDaily = "2".repeat(32)
  const acctGone = "3".repeat(32)

  // Seed: acctGone is >2 years old, acctDaily is 120 days old (folds into daily), acctSnap is recent (stays in snapshots).
  recordReport(db, [account({ id: acctGone })], { now: baseDay })
  const day650 = baseDay + 650 * DAY
  recordReport(db, [account({ id: acctDaily })], { now: day650 })
  const day770 = baseDay + 770 * DAY
  recordReport(db, [account({ id: acctSnap })], { now: day770 })

  const plan = db.prepare("EXPLAIN QUERY PLAN DELETE FROM last_state WHERE NOT EXISTS (SELECT 1 FROM snapshots s WHERE s.account_id = last_state.account_id) AND NOT EXISTS (SELECT 1 FROM daily d WHERE d.account_id = last_state.account_id)")
    .all()
    .map(r => r.detail)
  assert.ok(plan.some(line => line.includes("SEARCH s USING PRIMARY KEY (account_id=?)")), plan.join(" | "))
  assert.ok(plan.some(line => line.includes("SEARCH d USING PRIMARY KEY (account_id=?)")), plan.join(" | "))
  assert.ok(!plan.some(line => /\b(?:UNION|SCAN snapshots|SCAN daily)\b/.test(line)), plan.join(" | "))

  // Compact at day770 already ran via recordReport: acctGone is pruned (>730d), acctDaily is in daily, acctSnap is in snapshots.
  const stateIds = () => db.prepare("SELECT account_id FROM last_state ORDER BY account_id").all().map(r => r.account_id)
  assert.deepEqual(stateIds(), [acctSnap, acctDaily])
  assert.equal(db.prepare("SELECT count(*) AS n FROM snapshots WHERE account_id = ?").get(acctDaily).n, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM daily WHERE account_id = ?").get(acctDaily).n, 1)

  // Advance past 2 years for acctDaily while keeping acctSnap alive: acctDaily leaves last_state, acctSnap stays.
  const day1400 = baseDay + 1400 * DAY
  recordReport(db, [account({ id: acctSnap })], { now: day1400 })
  assert.deepEqual(stateIds(), [acctSnap])
})

test("compact skips VACUUM when freelist_count is 0 and runs VACUUM when freelist_count > 0", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const baseDay = Math.floor(T0 / DAY) * DAY

  const execSql = []
  const origExec = db.exec.bind(db)
  db.exec = (sql) => {
    execSql.push(sql)
    return origExec(sql)
  }

  // Fresh 0-freelist DB: weekly compact marks vacuumed without executing VACUUM.
  recordReport(db, [account()], { now: baseDay })
  assert.equal(db.prepare("PRAGMA freelist_count").get().freelist_count, 0)
  assert.equal(execSql.some(sql => /\bVACUUM\b/i.test(sql)), false, execSql.join(" | "))
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'vacuumed'").get()?.value, String(Math.floor(Math.floor(baseDay / DAY) / 7)))

  // Seed enough old hourly rows to span multiple pages so deleting them creates freelist pages.
  const ins = db.prepare("INSERT OR REPLACE INTO snapshots VALUES (?, ?, 'codex', ?, 'ready', 80, NULL, 50, NULL, NULL, 'plus', 1, 'Weekly', NULL)")
  origExec("BEGIN")
  for (let h = 0; h < 600; h++) ins.run(ID, baseDay + h * HOUR, "work".repeat(12))
  origExec("COMMIT")

  // Move past the 90-day cutoff into a later week: compact deletes old snapshots (freelist_count > 0) and runs VACUUM.
  execSql.length = 0
  const later = baseDay + 130 * DAY
  compact(db, later)
  assert.equal(execSql.some(sql => /\bVACUUM\b/i.test(sql)), true, execSql.join(" | "))
  assert.equal(db.prepare("PRAGMA freelist_count").get().freelist_count, 0)

  // A subsequent week with 0 freelist pages skips VACUUM again.
  execSql.length = 0
  compact(db, later + 14 * DAY)
  assert.equal(execSql.some(sql => /\bVACUUM\b/i.test(sql)), false, execSql.join(" | "))
})

const snapshot = db => {
  const insert = db.prepare("INSERT INTO snapshots VALUES (?, ?, 'codex', 'x', 'ready', NULL, NULL, ?, NULL, ?, NULL, NULL, NULL, NULL)")
  return (id, at, week, limit = null) => insert.run(id, at, week, limit)
}

test("a series packs each account from its first reading, with null for missing hours and days", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const add = snapshot(db)
  const other = "b".repeat(32)
  const day = Math.floor(T0 / DAY) * DAY
  add(other, day + 2 * HOUR, null, 40)
  add(other, day + 3 * HOUR, 0, null)
  add(ID, day + HOUR, 90)
  add(ID, day + 4 * HOUR, 70)
  add(ID, day + 2 * DAY, 60)
  assert.deepEqual(readSeries(db, { resolution: "hour", from: day, to: day + 5 * HOUR }), [
    { account: ID, from: day + HOUR, step: HOUR, week: [90, null, null, 70] },
    { account: other, from: day + 2 * HOUR, step: HOUR, week: [null, 0], limit: [40, null] },
  ])
  assert.deepEqual(readSeries(db, { resolution: "day", from: day, to: day + 3 * DAY }), [
    { account: ID, from: day, step: DAY, week: [70, null, 60] },
    { account: other, from: day, step: DAY, week: [0] },
  ])
  assert.deepEqual(readSeries(db, { resolution: "day", from: day, to: day + 3 * DAY, afterAccount: ID }).map(row => row.account), [other])
  assert.deepEqual(readSeries(db, { from: day + 3 * DAY, to: day + 4 * DAY }), [])
})

test("a daily series joins compacted days with recent hours past one database page", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const today = Math.floor(Date.now() / DAY) * DAY
  const accounts = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(32, "0"))
  const add = snapshot(db)
  const daily = db.prepare("INSERT INTO daily VALUES (?, ?, 'codex', 'x', NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL, NULL)")
  db.exec("BEGIN")
  for (const [i, id] of accounts.entries()) {
    for (let d = 500; d >= 90; d--) daily.run(id, today - d * DAY, (d + i) % 100)
    for (let d = 89; d >= 1; d--) add(id, today - d * DAY + 5 * HOUR, (d + i) % 100)
  }
  db.exec("COMMIT")
  const rows = readSeries(db, { resolution: "day" })
  assert.deepEqual(rows.map(row => row.account), accounts)
  for (const [i, row] of rows.entries())
    assert.deepEqual(row, { account: accounts[i], from: today - 500 * DAY, step: DAY, week: Array.from({ length: 500 }, (_, d) => (500 - d + i) % 100) })
})

test("a series stays bounded for any range and for readings off the hour or in the future", (t) => {
  const db = openHistory(folder(t))
  t.after(() => db.close())
  const add = snapshot(db)
  const hour = Math.floor(Date.now() / HOUR) * HOUR
  add(ID, -5 * HOUR - 1, 1)
  add(ID, 0, 2)
  add(ID, hour - 5 * HOUR, 50)
  add(ID, hour - 5 * HOUR + 1, 45)
  add(ID, hour - 4 * HOUR - 1, null, 30)
  add(ID, hour - 3 * HOUR + 7, 40)
  add(ID, hour + 100_000 * DAY, 3)
  const range = { from: -Number.MAX_SAFE_INTEGER, to: Number.MAX_SAFE_INTEGER }
  const expected = [{ account: ID, from: hour - 5 * HOUR, step: HOUR, week: [45, null, 40], limit: [30, null, null] }]
  assert.deepEqual(readSeries(db, { resolution: "hour", ...range }), expected)
  const [days] = readSeries(db, { resolution: "day", ...range })
  assert.ok(days.week.length <= 2)
  assert.equal(days.week.at(-1), 40)
})

test("the series reader pages by account, checks its params and answers without a history file", (t) => {
  const data = folder(t)
  const read = historyMethods({ where: { data } })["history.read"]
  const range = { resolution: "hour", from: T0 - DAY, to: T0 + DAY }
  const run = params => read.run({ reader: "teleproxy.series", ...range, ...params })
  assert.deepEqual(run().rows, [])
  const db = openHistory(data)
  t.after(() => db.close())
  const accounts = Array.from({ length: 205 }, (_, i) => i.toString(16).padStart(32, "0"))
  recordReport(db, accounts.map(id => account({ id })), { now: T0 })
  const first = run()
  assert.deepEqual([first.rows.length, first.truncated, first.nextCursor], [200, true, { afterAccount: accounts[199] }])
  const last = run(first.nextCursor)
  assert.deepEqual([last.truncated, last.nextCursor], [false, undefined])
  assert.deepEqual([...first.rows, ...last.rows], readSeries(db, range))
  for (const params of [{ resolution: undefined }, { resolution: "minute" }, { from: "0" }, { to: Infinity }, { afterAccount: "../x" }])
    assert.throws(() => run(params), { code: "host:invalid_params" })
})
