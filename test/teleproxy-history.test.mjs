import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { startLink } from "../cli/src/link.mjs"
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

  recordReport(db, [account({ credits: 0, creditExpiries: [] })], { now: T0 + HOUR, source: "everyplace" })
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

test("teleproxy.history needs the teleproxy scope", async (t) => {
  const root = folder(t)
  const { env, where } = fixtures(root)
  const db = openHistory(where.data)
  recordReport(db, [account()], { now: T0 })
  recordReport(db, [account({ credits: 0, creditExpiries: [] })], { now: T0 + HOUR })
  db.close()
  const served = await startLink({ where, env, siteOrigin: SITE, logger: { info() {}, warn() {} }, port: await freePort(), tailscale: false })
  t.after(() => served.close())
  const reader = (await pairDevice(env, "reader")).open()
  const teleproxy = (await pairDevice(env, "quotas", "--teleproxy")).open()
  t.after(() => { reader.close(); teleproxy.close() })
  await assert.rejects(reader.request("teleproxy.history", {}), { code: "insufficient_scope" })
  await assert.rejects(reader.request("teleproxy.events", {}), { code: "insufficient_scope" })
  assert.equal((await teleproxy.request("teleproxy.history", { resolution: "hour" })).rows.length, 2)
  assert.deepEqual((await teleproxy.request("teleproxy.events", {})).events.map(e => e.kind), ["credit_spent"])
  await assert.rejects(teleproxy.request("teleproxy.history", { account: "../x" }), { code: "host:bad_request" })
  await assert.rejects(teleproxy.request("teleproxy.history", { resolution: "minute" }), { code: "host:bad_request" })
})
