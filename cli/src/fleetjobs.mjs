import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { projectLabel } from "./usage/project-label.mjs"

const ms = seconds => Math.round(seconds * 1000)
const utcDay = time => new Date(time).toISOString().slice(0, 10)
const HEAD = 1024
const EMPTY_HASH = createHash("sha256").digest("hex")

function hashBlock(fd, length, start = 0) {
  if (length <= 0) return EMPTY_HASH
  const buf = Buffer.allocUnsafe(length)
  const n = readSync(fd, buf, 0, length, start)
  return createHash("sha256").update(buf.subarray(0, n)).digest("hex")
}

function beforeOffset(fd, offset) {
  const size = Math.min(HEAD, offset)
  return hashBlock(fd, size, offset - size)
}

export async function fleetStatus(env) {
  const { stdout } = await promisify(execFile)("fj", ["status", "--json"], { env, timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
  const { schema, jobs } = JSON.parse(stdout)
  if (schema !== "fleetjobs/status@1") throw new Error("Unsupported fleetjobs status format.")
  return jobs
}

// Keep only the fields we display. Raw fleetjobs records can contain credentials.
function summary(job) {
  return {
    project: projectLabel(job.worktree ?? job.cwd) ?? "other", lane: job.lane, submittedAt: ms(job.submittedAt),
    startedAt: job.startedAt == null ? undefined : ms(job.startedAt),
    remote: !!job.where && job.where !== "local",
  }
}

function parseFinishedLine(line) {
  if (!line) return null
  let job
  try {
    job = JSON.parse(line)
  } catch {
    return null // A crashed writer can leave a partial line.
  }
  if (job.schema !== "fleetjobs/job@1" || job.state !== "done") return null
  const row = summary(job)
  const endedAt = ms(job.endedAt)
  const finalRun = row.startedAt == null ? 0 : endedAt - row.startedAt
  const attemptRun = job.attempts.reduce((sum, attempt, index) => sum + (
    Number.isFinite(attempt.seconds) && attempt.seconds >= 0 ? ms(attempt.seconds)
      : index === job.attempts.length - 1 ? finalRun : 0
  ), 0)
  const runMs = row.startedAt == null ? undefined : Math.max(0, Math.min(endedAt - row.submittedAt, job.attempts.length ? attemptRun : finalRun))
  return {
    ...row, endedAt, runMs, failed: job.exit !== 0,
    remote: job.attempts.some(a => a.where !== "local"), retried: job.attempts.length > 1,
  }
}

function readFinished(file) {
  const rows = []
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const row = parseFinishedLine(line)
    if (row) rows.push(row)
  }
  return rows
}

const activeCache = new Map()
function readActive(file) {
  const prev = activeCache.get(file)
  const stat = statSync(file)
  if (prev && prev.dev === stat.dev && prev.ino === stat.ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs)
    return prev.tailRows.length ? [...prev.rows, ...prev.tailRows] : prev.rows
  const fd = openSync(file, "r")
  try {
    const info = fstatSync(fd)
    const append = prev && prev.dev === info.dev && prev.ino === info.ino && info.size > prev.size && prev.offset <= info.size
      && hashBlock(fd, prev.headLen) === prev.head && beforeOffset(fd, prev.offset) === prev.tail
    let offset = append ? prev.offset : 0
    // Keep the cached rows at their old offset if a later read fails.
    const rows = append ? prev.rows.slice() : []
    const len = info.size - offset
    let tailRows = []
    if (len > 0) {
      const buf = Buffer.allocUnsafe(len)
      let filled = 0
      while (filled < len) {
        const n = readSync(fd, buf, filled, len - filled, offset + filled)
        if (n === 0) break
        filled += n
      }
      const chunk = buf.subarray(0, filled)
      const lastNl = chunk.lastIndexOf(10)
      if (lastNl !== -1) {
        for (const line of chunk.toString("utf8", 0, lastNl).split("\n")) {
          const row = parseFinishedLine(line)
          if (row) rows.push(row)
        }
        offset += lastNl + 1
      }
      if (lastNl + 1 < filled) {
        const row = parseFinishedLine(chunk.toString("utf8", lastNl + 1, filled))
        if (row) tailRows = [row]
      }
    }
    const headLen = Math.min(HEAD, offset)
    if (activeCache.size > 32) activeCache.clear()
    activeCache.set(file, {
      dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs,
      offset, headLen, head: hashBlock(fd, headLen), tail: beforeOffset(fd, offset), rows, tailRows,
    })
    return tailRows.length ? [...rows, ...tailRows] : rows
  } finally {
    closeSync(fd)
  }
}

// Status only includes ten minutes of completions. Rotated logs are immutable.
const rolled = new Map()
function scanHistory(dir, since, names) {
  const rows = []
  const keep = new Set()
  for (const name of names) {
    const roll = /^jobs\.jsonl\.(\d+)-\d+$/.exec(name)
    if (name !== "jobs.jsonl" && (!roll || ms(Number(roll[1])) < since)) continue
    const file = join(dir, name)
    const jobs = roll ? (rolled.get(file) ?? readFinished(file)) : readActive(file)
    if (roll) {
      keep.add(file)
      rolled.set(file, jobs)
    }
    for (const row of jobs) if (row.endedAt >= since) rows.push(row)
  }
  for (const file of rolled.keys()) if (!keep.has(file)) rolled.delete(file)
  return rows.sort((a, b) => b.endedAt - a.endedAt)
}

function history(dir, since) {
  const active = join(dir, "jobs.jsonl")
  const identity = () => {
    const info = statSync(active, { throwIfNoEntry: false })
    return info && `${info.dev}:${info.ino}`
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = identity()
      const names = statSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir) : []
      const rows = scanHistory(dir, since, names)
      if (before === identity()) return rows
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
  }
  throw new Error("Fleetjobs logs changed during the scan. Try again on the next sync.")
}

export async function jobReport(home, env, now = Date.now()) {
  const status = await fleetStatus(env)
  const live = status.filter(job => job.state === "running" || job.state === "queued")
  const queue = live.slice(0, 100).map(job => ({
    ...summary(job), estimateMs: job.estimate == null ? undefined : ms(job.estimate),
  }))
  const dir = join(env.FLEETJOBS_DIR ?? join(home, ".local/state/fleetjobs"), "log")
  const rows = history(dir, Date.parse(utcDay(now)) - 6 * 86_400_000)
  const days = new Map()
  const projects = new Map()
  for (const row of rows) {
    const { project, lane, runMs, submittedAt, endedAt } = row
    const day = utcDay(endedAt)
    const key = day + lane
    if (!days.has(key)) days.set(key, {
      day, lane, count: 0, waitMs: 0, runMs: 0, waitedLonger: 0, failed: 0, retried: 0, remote: 0, neverStarted: 0,
    })
    const totals = days.get(key)
    if (runMs == null) {
      totals.neverStarted++
      continue
    }
    const wait = endedAt - submittedAt - runMs
    if (!projects.has(project)) projects.set(project, { project, count: 0, waitMs: 0, runMs: 0 })
    for (const group of [totals, projects.get(project)]) {
      group.count++
      group.waitMs += wait
      group.runMs += runMs
    }
    if (wait > runMs) totals.waitedLonger++
    if (row.failed) totals.failed++
    if (row.retried) totals.retried++
    if (row.remote) totals.remote++
  }
  return {
    reportedAt: now, queue, liveCount: live.length, recent: rows.slice(0, 20), days: [...days.values()],
    projects: [...projects.values()].sort((a, b) => b.runMs - a.runMs).slice(0, 10),
  }
}
