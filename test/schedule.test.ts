import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { nextRun, Schedule, type TaskSchedule } from "../shared/schedule.ts"

const MINUTE = 60_000
const DAY = 86_400_000

const refFormats = new Map<string, Intl.DateTimeFormat>()
function refWall(at: number, timeZone: string) {
  let format = refFormats.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    })
    refFormats.set(timeZone, format)
  }
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!)
}

const refOffset = (at: number, timeZone: string) => refWall(at, timeZone) - Math.floor(at / MINUTE) * MINUTE

function refInstant(local: number, timeZone: string) {
  const before = local - refOffset(local - DAY, timeZone)
  const after = local - refOffset(local + DAY, timeZone)
  const matches = [before, after].filter(at => refWall(at, timeZone) === local)
  if (matches.length) return Math.min(...matches)
  let [low, high] = [Math.min(before, after), Math.max(before, after)]
  while (high - low > MINUTE) {
    const middle = low + Math.floor((high - low) / 2 / MINUTE) * MINUTE
    if (refWall(middle, timeZone) > local) high = middle
    else low = middle
  }
  return high
}

function refNextRun(schedule: TaskSchedule, after: number) {
  const { timeZone } = schedule
  const daily = schedule.every === "day" || schedule.every === "week" ? schedule : null
  const step = schedule.every === "6h" ? 6 : 1
  const times = daily
    ? [Number(daily.at.slice(0, 2)) * 60 + Number(daily.at.slice(3))]
    : Array.from({ length: 24 / step }, (_, i) => i * step * 60)
  const days = daily?.days
  const today = Math.floor(refWall(after, timeZone) / DAY) * DAY
  for (let day = today; day <= today + 8 * DAY; day += DAY) {
    if (days && !days.includes(new Date(day).getUTCDay())) continue
    for (const minutes of times) {
      const at = refInstant(day + minutes * MINUTE, timeZone)
      if (at > after) return at
    }
  }
  throw new Error("No run within a week.")
}

test("nextRun matches reference implementation across all schedule kinds, timezones, and DST transitions", () => {
  const zones = [
    "Europe/Madrid",
    "America/New_York",
    "UTC",
    "Asia/Tokyo",
    "Asia/Kolkata",
    "Australia/Lord_Howe",
    "Antarctica/Troll",
    "Pacific/Chatham",
  ]
  const specs: Record<string, unknown>[] = [
    { every: "hour" },
    { every: "6h" },
    { every: "day", at: "00:00" },
    { every: "day", at: "01:30" },
    { every: "day", at: "02:30" },
    { every: "day", at: "09:00" },
    { every: "day", at: "23:45" },
    { every: "day", at: "18:30", days: [1, 2, 3, 4, 5] },
    { every: "day", at: "10:00", days: [0, 6] },
    { every: "week", at: "08:30", days: [1] },
    { every: "week", at: "02:15", days: [0] },
  ]
  const windows = [
    { anchor: "2026-01-15T23:00:00Z", steps: 4 }, // midnight wrap
    { anchor: "2026-03-08T00:00:00Z", steps: 28 }, // America/New_York spring-forward
    { anchor: "2026-03-29T00:00:00Z", steps: 28 }, // Europe/Madrid + Antarctica/Troll spring-forward
    { anchor: "2026-04-04T12:00:00Z", steps: 28 }, // Southern hemisphere fall-back
    { anchor: "2026-10-03T12:00:00Z", steps: 28 }, // Southern hemisphere spring-forward
    { anchor: "2026-10-25T00:00:00Z", steps: 28 }, // Europe/Madrid + Antarctica/Troll fall-back
    { anchor: "2026-11-01T00:00:00Z", steps: 28 }, // America/New_York fall-back
    { anchor: "2026-12-31T23:30:00Z", steps: 4 }, // year wrap
  ]

  let checked = 0
  for (const timeZone of zones) {
    for (const spec of specs) {
      const sched = v.parse(Schedule, { ...spec, timeZone })
      for (const { anchor, steps } of windows) {
        const base = Date.parse(anchor)
        for (let step = 0; step < steps; step++) {
          const after = base + step * 60 * MINUTE + (step % 2 ? 17_000 : 0)
          assert.deepStrictEqual(
            nextRun(sched, after),
            refNextRun(sched, after),
            `Mismatch for ${JSON.stringify(sched)} after ${new Date(after).toISOString()}`,
          )
          checked++
        }
      }
    }
  }
  assert.ok(checked > 10_000)
})

test("nextRun hourly at 23:30 avoids scanning earlier slots and uses <= 10 formatToParts calls", () => {
  const orig = Intl.DateTimeFormat.prototype.formatToParts
  let calls = 0
  Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
    calls++
    return orig.apply(this, args)
  }
  try {
    const madridHour = v.parse(Schedule, { every: "hour", timeZone: "Europe/Madrid" })
    // 2026-01-15T22:30:00Z is 23:30 in Europe/Madrid (UTC+1)
    const after = Date.parse("2026-01-15T22:30:00Z")
    const result = nextRun(madridHour, after)
    assert.equal(new Date(result).toISOString(), "2026-01-15T23:00:00.000Z")
    assert.ok(calls <= 10, `expected <= 10 formatToParts calls, got ${calls}`)

    calls = 0
    const madrid6h = v.parse(Schedule, { every: "6h", timeZone: "Europe/Madrid" })
    const result6h = nextRun(madrid6h, after)
    assert.equal(new Date(result6h).toISOString(), "2026-01-15T23:00:00.000Z")
    assert.ok(calls <= 10, `expected <= 10 formatToParts calls for 6h, got ${calls}`)
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = orig
  }
})
