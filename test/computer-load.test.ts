import assert from "node:assert/strict"
import { test } from "node:test"
import { dayPeak, recordLoad, type ComputerLoad } from "../shared/computer-load.ts"

const HOUR = 3_600_000
const now = 500_000 * HOUR

test("keeps one entry per hour with the busiest CPU and the least free memory", () => {
  let load: ComputerLoad | null = null
  for (const [cpu, free] of [[20, 900], [80, 700], [35, 800]] as const) load = recordLoad(load, cpu, free, now)
  assert.deepEqual(load, { cpu: 35, hours: [[500_000, 80, 700]] })
})

test("a peak leaves after 24 hours, even when the computer stops reporting", () => {
  const load = recordLoad(recordLoad(null, 95, 100, now), 10, 900, now + 23 * HOUR)
  assert.deepEqual(dayPeak(load, now + 23 * HOUR), { cpu: 95, memoryFree: 100 })
  assert.deepEqual(dayPeak(load, now + 24 * HOUR), { cpu: 10, memoryFree: 900 })
  assert.deepEqual(dayPeak(load, now + 50 * HOUR), { cpu: null, memoryFree: null })
  assert.equal(recordLoad(load, 10, 900, now + 24 * HOUR).hours.length, 2)
})

test("a sync without a CPU reading keeps the peak of the hour", () => {
  const load = recordLoad(recordLoad(null, 60, 500, now), null, 400, now)
  assert.deepEqual(load, { cpu: null, hours: [[500_000, 60, 400]] })
  assert.deepEqual(dayPeak(null, now), { cpu: null, memoryFree: null })
})
