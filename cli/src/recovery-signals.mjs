import { existsSync, readFileSync } from "node:fs"
import { request } from "node:http"
import { freemem, totalmem } from "node:os"
import { join } from "node:path"

// The two outside facts the supervisor waits on: memory on this computer and quota in the Teleproxy pool.

const MAX_PRESSURE = 5.0 // full avg10 % on the agents' slice, as the watchtower reads it
const HEADROOM = 3 * 2 ** 30 // bytes under the slice's MemoryHigh
const MIN_FREE = 2 * 2 ** 30

export const agentSlice = uid => `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/app-t3code.slice`

const read = (file, fallback = "") => (existsSync(file) ? readFileSync(file, "utf8") : fallback)

/** { low, why }: low memory stall on the agents' slice, or enough free memory where there is no slice (macOS). */
export function memoryState({ slice, free = freemem(), total = totalmem() } = {}) {
  if (slice && existsSync(join(slice, "memory.pressure"))) {
    let full = 0
    for (const line of read(join(slice, "memory.pressure")).split("\n"))
      if (line.startsWith("full ")) full = Number(Object.fromEntries(line.split(" ").slice(1).map(pair => pair.split("="))).avg10)
    const current = Number(read(join(slice, "memory.current"), "0").trim()) || 0
    const high = read(join(slice, "memory.high")).trim()
    if (full > MAX_PRESSURE) return { low: false, why: `memory stall ${full.toFixed(0)}%` }
    if (/^\d+$/.test(high) && current > Number(high) - HEADROOM) return { low: false, why: `agents use ${Math.round(current / 2 ** 30)} of ${Math.round(Number(high) / 2 ** 30)} GB` }
    return { low: true, why: `stall ${full.toFixed(0)}%` }
  }
  const ok = free >= MIN_FREE && free >= total * 0.15
  return { low: ok, why: `${(free / 2 ** 30).toFixed(1)} GB free` }
}

const WANTED = { codex: "codex", claudeAgent: "claude" }

function status(poolDir) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: join(poolDir, "control.sock"), method: "POST", path: "/status", signal: AbortSignal.timeout(10_000) }, (res) => {
      let body = ""
      res.on("data", chunk => { body += chunk })
      res.on("end", () => res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error("Control operation refused")))
    })
    req.on("error", reject)
    req.end("{}")
  })
}

const exhausted = (window, now) => window && window.left !== undefined && window.left <= 0 && !(window.renews && window.renews <= now)

/**
 * What Teleproxy knows about a thread's provider: { available } when an account has capacity,
 * and { resetAt } for the earliest reset it has seen. undefined when there is no pool to ask.
 */
export async function poolCapacity(poolDir, provider, now = Date.now()) {
  const wanted = WANTED[provider]
  if (!poolDir || !wanted) return undefined
  let accounts
  try {
    accounts = (await status(poolDir)).filter(account => account.provider === wanted)
  } catch {
    return undefined // no pool on this computer, or it is not running
  }
  const open = accounts.filter(a => a.state === "ready" && !exhausted(a.session, now) && !exhausted(a.week, now))
  const resets = accounts.flatMap(a => [a.retriesAt, ...[a.session, a.week].filter(w => exhausted(w, now)).map(w => w.renews)]).filter(t => t > now)
  return { available: open.length > 0, resetAt: resets.length ? Math.min(...resets) : undefined }
}
