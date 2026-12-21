const HOUR = 3_600_000

/** One hour of a computer: its hour since the epoch, the busiest CPU percentage and the least free memory in bytes. */
export type LoadHour = [hour: number, cpu: number | null, memoryFree: number | null]
/** `cpu` is the average percentage since the previous sync. `hours` covers the last 24 hours. */
export interface ComputerLoad { cpu: number | null; hours: LoadHour[] }

const recent = (hours: readonly LoadHour[], now: number) => hours.filter(([hour]) => hour > Math.floor(now / HOUR) - 24)
const pick = (choose: (...values: number[]) => number, values: (number | null)[]) => {
  const known = values.filter(value => value != null)
  return known.length ? choose(...known) : null
}

export function recordLoad(previous: ComputerLoad | null, cpu: number | null, memoryFree: number | null, now: number): ComputerLoad {
  const hour = Math.floor(now / HOUR)
  const hours = recent(previous?.hours ?? [], now)
  const current = hours.find(entry => entry[0] === hour)
  return {
    cpu,
    hours: [
      ...hours.filter(entry => entry !== current),
      [hour, pick(Math.max, [cpu, current?.[1] ?? null]), pick(Math.min, [memoryFree, current?.[2] ?? null])],
    ],
  }
}

/** The busiest CPU and the least free memory in the last 24 hours. */
export function dayPeak(load: ComputerLoad | null, now: number) {
  const hours = recent(load?.hours ?? [], now)
  return { cpu: pick(Math.max, hours.map(entry => entry[1])), memoryFree: pick(Math.min, hours.map(entry => entry[2])) }
}
