import test from "node:test"
import assert from "node:assert/strict"
import { quotaWindow } from "../app/utils/quota-window.ts"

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
