import test from "node:test"
import assert from "node:assert/strict"
import { quotaForecast, quotaOutlook, quotaPast, weeklyQuota } from "../app/utils/quota-window.ts"

const day = 86_400_000
const renews = 7 * day
const outs = (limit: { left: number; renews: number | null }, now: number) => quotaForecast([limit], now).gaps

test("one account runs out at its pace so far, or lasts until the reset", () => {
  assert.deepEqual(outs({ left: 50, renews }, day), [{ from: 2 * day, to: renews }])
  assert.deepEqual(outs({ left: 0, renews }, day), [{ from: day, to: renews }])
  assert.deepEqual(outs({ left: 50, renews }, 4 * day), [])
  assert.deepEqual(outs({ left: 100, renews }, 4 * day), [])
})

test("the first busy hour of a week isn't a trend", () => {
  assert.equal(outs({ left: 95, renews }, day / 24).length, 0)
})

test("an account without a current weekly window has no pace", () => {
  for (const end of [null, 0, day, 9 * day]) {
    const forecast = quotaForecast([{ left: 40, renews: end }], day)
    assert.equal(forecast.perDay, 0)
    assert.equal(quotaOutlook(forecast, day).text, "Pace unknown")
  }
  const mixed = quotaForecast([{ left: 100, renews }, { left: 40, renews: null }], day)
  assert.equal(quotaOutlook(mixed, day).text, "Pace unknown")
  assert.equal(quotaOutlook(quotaForecast([{ left: 0, renews: null }], day), day).text, "Used up")
})

test("a reset lifts the average, and the other accounts cover one that runs out", () => {
  const { points, gaps, perDay } = quotaForecast([{ left: 10, renews: 5 * day }, { left: 90, renews }], 4 * day)
  const at = (x: number) => points.filter(point => point.x === x).map(point => Math.round(point.y))
  assert.equal(Math.round(perDay), Math.round((90 / 6 + 10 / 4) / 2))
  assert.deepEqual(gaps, [])
  assert.deepEqual(at(5 * day), [41, 91])
  assert.equal(points.find(point => point.x === 5 * day)!.accounts[0], 0)
})

test("the pool is empty only when every account is", () => {
  const forecast = quotaForecast([{ left: 0, renews: 6 * day }, { left: 20, renews }], 4 * day)
  assert.equal(forecast.gaps.length, 1)
  assert.equal(forecast.gaps[0]!.to, 6 * day)
  assert.match(quotaOutlook(forecast, 4 * day).text, /^Runs out in 12h, 1d 12h before the next reset$/)
})

test("the outlook covers a pool that lasts, is idle or is already empty", () => {
  const outlook = (left: number, now = 4 * day) => quotaOutlook(quotaForecast([{ left, renews }], now), now).text
  assert.equal(outlook(60), "About 30% left at the next reset")
  assert.equal(outlook(100), "Idle")
  assert.equal(outlook(0), "Used up. Next reset in 3d")
})

test("past readings average the accounts and keep the last value of a quiet one", () => {
  const rows = [
    { account: "b", at: 2 * day, week: 40 }, { account: "a", at: day, week: 80 }, { account: "a", at: 3 * day, week: 60 },
    { account: "gone", at: day, week: 0 }, { account: "a", at: 5 * day, week: 10 }, { account: "a", at: 2 * day, week: null },
  ]
  assert.deepEqual(quotaPast(rows, ["a", "b"], 5 * day), [
    { x: day, y: 80, accounts: [80, null] }, { x: 2 * day, y: 60, accounts: [80, 40] }, { x: 3 * day, y: 50, accounts: [60, 40] },
  ])
})

test("weekly balances ignore session limits and hide expired or unavailable readings", () => {
  const account = {
    id: "a", name: "Work", provider: "codex" as const, state: "ready" as const, checkedAt: day,
    session: { left: 10, renews }, week: { left: 75, renews }, models: [], plan: null, credits: null, eligible: true, activity: [],
  }
  assert.equal(weeklyQuota(account, day).message, "75% left")
  assert.equal(weeklyQuota({ ...account, week: { left: 0, renews } }, day).message, "0% left")
  for (const [change, message] of [
    [{ checkedAt: 0 }, "Out of date"], [{ state: "paused" }, "Paused"],
    [{ week: null }, "No weekly limit"], [{ week: { left: 20, renews: day } }, "Updating"],
  ] as const) {
    const row = weeklyQuota({ ...account, ...change }, day)
    assert.equal(row.limit, null)
    assert.equal(row.message, message)
  }
})

test("model limits are listed only while the reading is current", () => {
  const account = {
    id: "a", name: "Work", provider: "claude" as const, state: "ready" as const, checkedAt: day, session: null, week: null,
    models: [{ name: "Fable", left: 20, renews }, { name: "Old", left: 1, renews: day }], plan: null, credits: null, eligible: true, activity: [],
  }
  assert.deepEqual(weeklyQuota(account, day).models.map(m => m.name), ["Fable"])
  assert.deepEqual(weeklyQuota({ ...account, state: "paused" as const }, day).models, [])
})
