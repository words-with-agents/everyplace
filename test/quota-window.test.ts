import test from "node:test"
import assert from "node:assert/strict"
import { quotaWindow, weeklyQuota } from "../app/utils/quota-window.ts"

const day = 86_400_000
const renews = 7 * day

test("weekly exhaustion uses elapsed time and omits estimates beyond the reset", () => {
  assert.deepEqual(quotaWindow({ left: 50, renews }, day), { start: 0, end: renews, out: 2 * day })
  assert.equal(quotaWindow({ left: 0, renews }, day)?.out, day)
  for (const left of [50, 100]) assert.equal(quotaWindow({ left, renews }, 4 * day)?.out, null)
})

test("missing and expired resets have no weekly window", () => {
  for (const end of [null, 0, day, 9 * day]) assert.equal(quotaWindow({ left: 40, renews: end }, day), undefined)
})

test("weekly balances ignore session limits and hide expired or unavailable readings", () => {
  const account = {
    id: "a", name: "Work", provider: "codex" as const, state: "ready" as const, checkedAt: day,
    session: { left: 10, renews }, week: { left: 75, renews }, models: [], plan: null, credits: null, eligible: true, activity: [],
  }
  assert.equal(weeklyQuota(account, day).message, "75% left")
  assert.equal(weeklyQuota({ ...account, week: { left: 0, renews } }, day).message, "0% left")
  for (const [change, message] of [
    [{ checkedAt: 0 }, "Out of date"], [{ state: "paused" }, "paused"],
    [{ week: null }, "No weekly limit"], [{ week: { left: 20, renews: day } }, "Updating"],
  ] as const) {
    const row = weeklyQuota({ ...account, ...change }, day)
    assert.equal(row.limit, null)
    assert.equal(row.message, message)
  }
})
