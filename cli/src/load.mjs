import { cpus } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { writeFile } from "./files.mjs"

const HOUR = 3_600_000
// Budget: `load.json` holds one entry per hour, for the current hour and the 24 before it.
const HOURS = 24
const known = values => values.filter(value => value != null)
const most = values => known(values).length ? Math.max(...known(values)) : null
const least = values => known(values).length ? Math.min(...known(values)) : null

let lastCpu
/** Average CPU percentage since the previous sync of this process, so a single `sync` reports none. */
function cpuLoad() {
  const next = cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, total: sum.total + Object.values(times).reduce((a, b) => a + b, 0) }), { idle: 0, total: 0 })
  const total = next.total - (lastCpu?.total ?? next.total)
  const idle = next.idle - (lastCpu?.idle ?? next.idle)
  lastCpu = next
  return total > 0 ? Math.min(100, Math.max(0, Math.round((1 - idle / total) * 100))) : null
}

function readHours(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return []
  }
}

/** The current CPU use, with the busiest CPU and the least free memory of the last 24 hours. The hourly readings stay in `data`. */
export function computerLoad(data, memoryFree, { cpu = cpuLoad(), now = Date.now() } = {}) {
  const file = join(data, "load.json")
  const hour = Math.floor(now / HOUR)
  const before = readHours(file)
  const current = before.find(entry => entry.hour === hour)
  const hours = [
    ...before.filter(entry => entry.hour < hour && entry.hour >= hour - HOURS),
    { hour, cpu: most([cpu, current?.cpu]), memoryFree: least([memoryFree, current?.memoryFree]) },
  ]
  if (JSON.stringify(hours) !== JSON.stringify(before)) writeFile(file, JSON.stringify(hours))
  return { cpu, cpuPeak: most(hours.map(entry => entry.cpu)), memoryFreeLow: least(hours.map(entry => entry.memoryFree)) }
}
