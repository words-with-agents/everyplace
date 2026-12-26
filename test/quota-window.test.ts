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

test("quotaPast matches reference output across edge cases without scanning accounts per row", () => {
  const hour = 3_600_000
  const reference = (rows: readonly { account: string; at: number; week: number | null }[], accounts: readonly string[], now: number) => {
    const last = new Map<string, number>()
    const points = new Map<number, { x: number; y: number; accounts: (number | null)[] }>()
    for (const row of rows.toSorted((a, b) => a.at - b.at)) {
      if (row.week === null || row.at >= now || !accounts.includes(row.account)) continue
      last.set(row.account, row.week)
      const x = Math.floor(row.at / hour) * hour
      let total = 0
      for (const v of last.values()) total += v
      points.set(x, { x, y: total / last.size, accounts: accounts.map(id => last.get(id) ?? null) })
    }
    return [...points.values()]
  }

  // Empty inputs, zero timestamps, multiple rows per hour, floats, null/unknown/future rows, unsorted order
  assert.deepEqual(quotaPast([], ["a"], day), [])
  assert.deepEqual(quotaPast([{ account: "a", at: 0, week: 50 }], [], day), [])
  const edgeRows = [
    { account: "b", at: 2 * hour + 500, week: 33.3 },
    { account: "a", at: 0, week: 0 },
    { account: "a", at: 2 * hour + 100, week: 66.7 },
    { account: "a", at: 2 * hour + 900, week: 50.5 },
    { account: "c", at: 3 * hour, week: 100 },
    { account: "b", at: 3 * hour + 100, week: null },
    { account: "unknown", at: 3 * hour + 200, week: 12 },
    { account: "a", at: 5 * hour, week: 99 },
    { account: "b", at: 1 * hour + 10, week: 25.25 },
  ]
  const expectedEdge = reference(edgeRows, ["a", "b", "c"], 5 * hour)
  const actualEdge = quotaPast(edgeRows, ["a", "b", "c"], 5 * hour)
  assert.equal(actualEdge.length, expectedEdge.length)
  for (let i = 0; i < expectedEdge.length; i++) {
    assert.equal(actualEdge[i]!.x, expectedEdge[i]!.x)
    assert.ok(Math.abs(actualEdge[i]!.y - expectedEdge[i]!.y) < 1e-12)
    assert.deepEqual(actualEdge[i]!.accounts, expectedEdge[i]!.accounts)
  }

  // Large dataset: verify exact parity and O(A) indexing instead of O(R*A) accounts.includes/map scans
  const accounts = Array.from({ length: 100 }, (_, i) => `acc_${i}`)
  const now = 1_760_000_000_000
  const largeRows: { account: string; at: number; week: number | null }[] = []
  for (let h = 168; h >= 1; h--) {
    const at = now - h * hour
    for (let a = 0; a < accounts.length; a++) {
      largeRows.push({ account: accounts[a]!, at: at + a * 10, week: (a * 7 + h) % 100 })
    }
  }
  let accountReads = 0
  const trackedAccounts = new Proxy(accounts, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) accountReads++
      return Reflect.get(target, prop, receiver)
    },
  })
  const actualLarge = quotaPast(largeRows, trackedAccounts, now)
  const expectedLarge = reference(largeRows, accounts, now)
  assert.deepEqual(actualLarge, expectedLarge)
  assert.ok(accountReads <= accounts.length * 4, `expected O(A) reads of accounts, got ${accountReads}`)
})
