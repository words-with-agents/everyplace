import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { projectLabel } from "./usage/project-label.mjs"

const DAY_MS = 86_400_000
const ms = seconds => Math.round(seconds * 1000)
const utcDay = time => new Date(time).toISOString().slice(0, 10)
const utcDayStart = time => Math.floor(time / DAY_MS) * DAY_MS
const HEAD = 1024
const EMPTY_HASH = createHash("sha256").digest("hex")
const LABEL_CACHE_LIMIT = 512

const projectLabels = new Map()
function cachedProjectLabel(cwd) {
  if (typeof cwd !== "string") return "other"
  const cached = projectLabels.get(cwd)
  if (cached !== undefined) return cached
  const value = projectLabel(cwd) ?? "other"
  if (projectLabels.size >= LABEL_CACHE_LIMIT) projectLabels.clear()
  projectLabels.set(cwd, value)
  return value
}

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
    project: cachedProjectLabel(job.worktree ?? job.cwd), lane: job.lane, submittedAt: ms(job.submittedAt),
    startedAt: job.startedAt == null ? undefined : ms(job.startedAt),
    remote: !!job.where && job.where !== "local",
  }
}

function timestampMs(seconds) {
  return Number.isFinite(seconds) && seconds >= 0 ? new Date(ms(seconds)).getTime() : NaN
}

function parseFinishedLine(line) {
  if (!line) return null
  let job
  try {
    job = JSON.parse(line)
  } catch {
    return null // A crashed writer can leave a partial line.
  }
  if (job?.schema !== "fleetjobs/job@1" || job.state !== "done" || !Array.isArray(job.attempts)) return null
  if (job.lane !== "heavy" && job.lane !== "light") return null
  const submittedAt = timestampMs(job.submittedAt)
  const endedAt = timestampMs(job.endedAt)
  const startedAt = job.startedAt == null ? undefined : timestampMs(job.startedAt)
  if (!(submittedAt <= endedAt)) return null
  if (startedAt != null && !(submittedAt <= startedAt && startedAt <= endedAt)) return null
  const finalRun = startedAt == null ? 0 : endedAt - startedAt
  const attempts = job.attempts
  let attemptRun = 0
  let remote = false
  for (let i = 0; i < attempts.length; i++) {
    const attempt = attempts[i]
    if (!attempt || typeof attempt !== "object" || Array.isArray(attempt)) return null
    if (attempt.where !== "local") remote = true
    attemptRun += Number.isFinite(attempt.seconds) && attempt.seconds >= 0 ? ms(attempt.seconds)
      : i === attempts.length - 1 ? finalRun : 0
  }
  const runMs = startedAt == null ? undefined : Math.max(0, Math.min(endedAt - submittedAt, attempts.length ? attemptRun : finalRun))
  return {
    project: cachedProjectLabel(job.worktree ?? job.cwd), lane: job.lane, submittedAt, startedAt,
    remote, endedAt, runMs, failed: job.exit !== 0, retried: attempts.length > 1,
  }
}

function newFileSummary() {
  return { days: new Map(), nextSeq: 0 }
}

function addRow(fileSummary, row) {
  const seq = fileSummary.nextSeq++
  const dayStart = utcDayStart(row.endedAt)
  let bucket = fileSummary.days.get(dayStart)
  if (!bucket) {
    bucket = { day: utcDay(dayStart), lanes: new Map(), projects: new Map(), recent: [] }
    fileSummary.days.set(dayStart, bucket)
  }
  const rec = bucket.recent
  if (rec.length < 20 || row.endedAt > rec[rec.length - 1].endedAt) {
    let idx = rec.length
    while (idx > 0 && row.endedAt > rec[idx - 1].endedAt) idx--
    rec.splice(idx, 0, row)
    if (rec.length > 20) rec.length = 20
  }
  const { project, lane, runMs, submittedAt, endedAt } = row
  let totals = bucket.lanes.get(lane)
  if (!totals) {
    totals = {
      day: bucket.day, lane, count: 0, waitMs: 0, runMs: 0, waitedLonger: 0,
      failed: 0, retried: 0, remote: 0, neverStarted: 0, latestAt: endedAt, latestSeq: seq,
    }
    bucket.lanes.set(lane, totals)
  } else if (endedAt > totals.latestAt) {
    totals.latestAt = endedAt
    totals.latestSeq = seq
  }
  if (runMs == null) {
    totals.neverStarted++
    return
  }
  const wait = endedAt - submittedAt - runMs
  let proj = bucket.projects.get(project)
  if (!proj) {
    proj = { project, count: 0, waitMs: 0, runMs: 0, latestAt: endedAt, latestSeq: seq }
    bucket.projects.set(project, proj)
  } else if (endedAt > proj.latestAt) {
    proj.latestAt = endedAt
    proj.latestSeq = seq
  }
  totals.count++
  totals.waitMs += wait
  totals.runMs += runMs
  proj.count++
  proj.waitMs += wait
  proj.runMs += runMs
  if (wait > runMs) totals.waitedLonger++
  if (row.failed) totals.failed++
  if (row.retried) totals.retried++
  if (row.remote) totals.remote++
}

function cloneFileSummary(source) {
  const out = { days: new Map(), nextSeq: source.nextSeq }
  for (const [dayStart, b] of source.days) {
    const lanes = new Map()
    for (const [k, v] of b.lanes) lanes.set(k, { ...v })
    const projects = new Map()
    for (const [k, v] of b.projects) projects.set(k, { ...v })
    out.days.set(dayStart, { day: b.day, lanes, projects, recent: b.recent.slice() })
  }
  return out
}

function addLines(fileSummary, text, minEndedAt = -Infinity, maxEndedAt = Infinity) {
  let start = 0
  for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
    const row = parseFinishedLine(text.slice(start, nl))
    if (row && row.endedAt >= minEndedAt && row.endedAt <= maxEndedAt) addRow(fileSummary, row)
    start = nl + 1
  }
  if (start < text.length) {
    const row = parseFinishedLine(text.slice(start))
    if (row && row.endedAt >= minEndedAt && row.endedAt <= maxEndedAt) addRow(fileSummary, row)
  }
}

function readFinished(file, minEndedAt = -Infinity, maxEndedAt = Infinity) {
  const fileSummary = newFileSummary()
  addLines(fileSummary, readFileSync(file, "utf8"), minEndedAt, maxEndedAt)
  return fileSummary
}

const activeCache = new Map()
function readActive(file) {
  const prev = activeCache.get(file)
  const stat = statSync(file)
  if (prev && prev.dev === stat.dev && prev.ino === stat.ino && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs)
    return prev.combined
  const fd = openSync(file, "r")
  try {
    const info = fstatSync(fd)
    const append = prev && prev.dev === info.dev && prev.ino === info.ino && info.size > prev.size && prev.offset <= info.size
      && hashBlock(fd, prev.headLen) === prev.head && beforeOffset(fd, prev.offset) === prev.tail
    let offset = append ? prev.offset : 0
    // Keep the cached summary at its old offset if a later read fails.
    const base = append ? cloneFileSummary(prev.base) : newFileSummary()
    const len = info.size - offset
    let tailRow = null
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
        addLines(base, chunk.toString("utf8", 0, lastNl))
        offset += lastNl + 1
      }
      if (lastNl + 1 < filled) {
        tailRow = parseFinishedLine(chunk.toString("utf8", lastNl + 1, filled))
      }
    }
    const combined = tailRow ? cloneFileSummary(base) : base
    if (tailRow) addRow(combined, tailRow)
    const headLen = Math.min(HEAD, offset)
    if (activeCache.size > 32) activeCache.clear()
    activeCache.set(file, {
      dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs,
      offset, headLen, head: hashBlock(fd, headLen), tail: beforeOffset(fd, offset), base, combined,
    })
    return combined
  } finally {
    closeSync(fd)
  }
}

// Status only includes ten minutes of completions. Rotated logs are immutable.
const rolled = new Map()
function scanHistory(dir, since, names, now) {
  // Allow ten minutes of clock skew within the current UTC day.
  const until = Math.min(now + 10 * 60_000, utcDayStart(now) + DAY_MS - 1)
  const untilDayStart = utcDayStart(until)
  const sinceDayStart = utcDayStart(since)
  const days = new Map()
  const projects = new Map()
  const recent = []
  const keep = new Set()
  let fileIndex = 0
  for (const name of names) {
    const roll = /^jobs\.jsonl\.(\d+)-\d+$/.exec(name)
    if (name !== "jobs.jsonl" && (!roll || ms(Number(roll[1])) < since)) continue
    const file = join(dir, name)
    const cached = roll ? (rolled.get(file) ?? readFinished(file)) : readActive(file)
    if (roll) {
      keep.add(file)
      rolled.set(file, cached)
    }
    // Re-filter only files where a cutoff splits a cached day. Keep caches independent of the report time.
    const splitStart = since !== sinceDayStart && cached.days.has(sinceDayStart)
    const splitEnd = cached.days.get(untilDayStart)?.recent[0]?.endedAt > until
    const fileSummary = splitStart || splitEnd ? readFinished(file, since, until) : cached
    for (const [dayStart, bucket] of fileSummary.days) {
      if (dayStart < sinceDayStart || dayStart > untilDayStart) continue
      for (const [lane, t] of bucket.lanes) {
        const key = bucket.day + lane
        const dst = days.get(key)
        if (!dst) {
          days.set(key, { ...t, latestFile: fileIndex })
        } else {
          dst.count += t.count
          dst.waitMs += t.waitMs
          dst.runMs += t.runMs
          dst.waitedLonger += t.waitedLonger
          dst.failed += t.failed
          dst.retried += t.retried
          dst.remote += t.remote
          dst.neverStarted += t.neverStarted
          if (t.latestAt > dst.latestAt) {
            dst.latestAt = t.latestAt
            dst.latestFile = fileIndex
            dst.latestSeq = t.latestSeq
          }
        }
      }
      for (const [project, p] of bucket.projects) {
        const dst = projects.get(project)
        if (!dst) {
          projects.set(project, { ...p, latestFile: fileIndex })
        } else {
          dst.count += p.count
          dst.waitMs += p.waitMs
          dst.runMs += p.runMs
          if (p.latestAt > dst.latestAt) {
            dst.latestAt = p.latestAt
            dst.latestFile = fileIndex
            dst.latestSeq = p.latestSeq
          }
        }
      }
      for (const row of bucket.recent) recent.push(row)
    }
    fileIndex++
  }
  for (const file of rolled.keys()) if (!keep.has(file)) rolled.delete(file)
  recent.sort((a, b) => b.endedAt - a.endedAt)
  return {
    recent: recent.slice(0, 20),
    days: [...days.values()]
      .sort((a, b) => (b.latestAt - a.latestAt) || (a.latestFile - b.latestFile) || (a.latestSeq - b.latestSeq))
      .map(({ day, lane, count, waitMs, runMs, waitedLonger, failed, retried, remote, neverStarted }) => ({
        day, lane, count, waitMs, runMs, waitedLonger, failed, retried, remote, neverStarted,
      })),
    projects: [...projects.values()]
      .sort((a, b) => (b.runMs - a.runMs) || (b.latestAt - a.latestAt) || (a.latestFile - b.latestFile) || (a.latestSeq - b.latestSeq))
      .slice(0, 10)
      .map(({ project, count, waitMs, runMs }) => ({ project, count, waitMs, runMs })),
  }
}

export function jobHistory(dir, since, now = Date.now()) {
  const active = join(dir, "jobs.jsonl")
  const identity = () => {
    const info = statSync(active, { throwIfNoEntry: false })
    return info && `${info.dev}:${info.ino}`
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = identity()
      const names = statSync(dir, { throwIfNoEntry: false }) ? readdirSync(dir) : []
      const result = scanHistory(dir, since, names, now)
      if (before === identity()) return result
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
  const { recent, days, projects } = jobHistory(dir, Date.parse(utcDay(now)) - 6 * DAY_MS, now)
  return { reportedAt: now, queue, liveCount: live.length, recent, days, projects }
}
