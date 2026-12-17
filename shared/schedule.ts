import * as v from "valibot"

const MINUTE = 60_000
const DAY = 86_400_000

function validZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone })
    return true
  } catch {
    return false
  }
}

const Day = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(6))

/**
 * When a task runs, in the wall clock of `timeZone`. `hour` runs at the top of each hour and `6h` at 00:00, 06:00,
 * 12:00 and 18:00. `day` runs at `at` (09:00 when left out) on `days` (0 is Sunday; every day when left out), and
 * `week` at `at` on its one day (Monday when left out).
 */
export const Schedule = v.pipe(
  v.strictObject({
    every: v.picklist(["hour", "6h", "day", "week"]),
    at: v.optional(v.pipe(v.string(), v.regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM, like 09:30."))),
    days: v.optional(v.pipe(v.array(Day), v.minLength(1), v.maxLength(7))),
    timeZone: v.pipe(v.string(), v.maxLength(64), v.check(validZone, "Use an IANA time zone, like Europe/Madrid.")),
  }),
  v.check(s => s.every === "day" || s.every === "week" || (s.at === undefined && s.days === undefined), "A time and days apply to daily and weekly tasks only."),
  v.check(s => s.every !== "week" || !s.days || s.days.length === 1, "A weekly task runs on one day."),
  v.transform(({ every, at, days, timeZone }): TaskSchedule => every === "hour" || every === "6h"
    ? { every, timeZone }
    : { every, at: at ?? "09:00", days: [...new Set(days ?? (every === "week" ? [1] : [0, 1, 2, 3, 4, 5, 6]))].sort((a, b) => a - b), timeZone }),
)
export type TaskSchedule =
  | { every: "hour" | "6h"; timeZone: string }
  | { every: "day" | "week"; at: string; days: number[]; timeZone: string }

const formats = new Map<string, Intl.DateTimeFormat>()

/** The wall clock of `timeZone` at instant `at`, as if that wall clock were UTC. */
function wall(at: number, timeZone: string) {
  let format = formats.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    formats.set(timeZone, format)
  }
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!)
}

const offset = (at: number, timeZone: string) => wall(at, timeZone) - Math.floor(at / MINUTE) * MINUTE

/**
 * The first instant whose wall clock reads `local`. A time that happens twice gives its first instant. A time
 * skipped by a daylight saving change gives the minute the clock jumps to.
 */
function instant(local: number, timeZone: string) {
  const before = local - offset(local - DAY, timeZone)
  const after = local - offset(local + DAY, timeZone)
  const matches = [before, after].filter(at => wall(at, timeZone) === local)
  if (matches.length) return Math.min(...matches)
  // In the gap: `after` still reads the old offset and `before` already the new one, so search the minute between them.
  let [low, high] = [Math.min(before, after), Math.max(before, after)]
  while (high - low > MINUTE) {
    const middle = low + Math.floor((high - low) / 2 / MINUTE) * MINUTE
    if (wall(middle, timeZone) > local) high = middle
    else low = middle
  }
  return high
}

/** The first run strictly after `after`. */
export function nextRun(schedule: TaskSchedule, after: number) {
  const { timeZone } = schedule
  const daily = schedule.every === "day" || schedule.every === "week" ? schedule : null
  const step = schedule.every === "6h" ? 6 : 1
  const times = daily ? [Number(daily.at.slice(0, 2)) * 60 + Number(daily.at.slice(3))] : Array.from({ length: 24 / step }, (_, i) => i * step * 60)
  const days = daily?.days
  const today = Math.floor(wall(after, timeZone) / DAY) * DAY
  // A week and a day cover every weekday, plus a day for a run that a clock change pushed past midnight.
  for (let day = today; day <= today + 8 * DAY; day += DAY) {
    if (days && !days.includes(new Date(day).getUTCDay())) continue
    for (const minutes of times) {
      const at = instant(day + minutes * MINUTE, timeZone)
      if (at > after) return at
    }
  }
  throw new Error("No run within a week.")
}

export const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

/** The schedule in plain words, such as "Every day at 09:00" or "Mondays at 08:30". */
export function describeSchedule(schedule: TaskSchedule) {
  const daily = schedule.every === "day" || schedule.every === "week" ? schedule : null
  if (!daily) return schedule.every === "hour" ? "Every hour" : "Every 6 hours"
  const { every, at, days } = daily
  const list = days.join()
  const when = every === "week" || days.length === 1 ? `${weekdays[days[0]!]}s`
    : list === "0,1,2,3,4,5,6" ? "Every day"
      : list === "1,2,3,4,5" ? "Weekdays"
        : list === "0,6" ? "Weekends"
          : days.map(day => weekdays[day]!.slice(0, 3)).join(", ")
  return `${when} at ${at}`
}
