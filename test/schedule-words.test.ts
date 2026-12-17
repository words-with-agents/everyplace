import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { describeSchedule, Schedule } from "../shared/schedule.ts"

const words = (input: Record<string, unknown>) => describeSchedule(v.parse(Schedule, { timeZone: "UTC", ...input }))

test("a schedule reads as plain words", () => {
  assert.equal(words({ every: "hour" }), "Every hour")
  assert.equal(words({ every: "6h" }), "Every 6 hours")
  assert.equal(words({ every: "day" }), "Every day at 09:00")
  assert.equal(words({ every: "day", at: "18:30", days: [5, 1, 2, 3, 4] }), "Weekdays at 18:30")
  assert.equal(words({ every: "day", at: "10:00", days: [6, 0] }), "Weekends at 10:00")
  assert.equal(words({ every: "day", at: "07:15", days: [1, 3, 5] }), "Mon, Wed, Fri at 07:15")
  assert.equal(words({ every: "day", at: "07:15", days: [2] }), "Tuesdays at 07:15")
  assert.equal(words({ every: "week", at: "08:30" }), "Mondays at 08:30")
  assert.equal(words({ every: "week", at: "17:00", days: [0] }), "Sundays at 17:00")
})
