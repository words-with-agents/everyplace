import { execFile } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { projectLabel } from "./usage/parse.mjs"

const ms = seconds => Math.round(seconds * 1000)
const utcDay = time => new Date(time).toISOString().slice(0, 10)

export async function fleetStatus(env) {
  const { stdout } = await promisify(execFile)("fj", ["status", "--json"], { env, timeout: 5000, maxBuffer: 8 * 1024 * 1024 })
  const { schema, jobs } = JSON.parse(stdout)
  if (schema !== "fleetjobs/status@1") throw new Error("Unsupported fleetjobs status format.")
  return jobs
}

// Keep only the fields we display. Raw fleetjobs records can contain credentials.
function summary(job) {
  return {
    project: projectLabel(job.cwd) ?? "other", lane: job.lane, submittedAt: ms(job.submittedAt),
    startedAt: job.startedAt == null ? undefined : ms(job.startedAt),
    remote: !!job.where && job.where !== "local",
  }
}

function readFinished(file) {
  const rows = []
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue
    let job
    try {
      job = JSON.parse(line)
    } catch {
      continue // A crashed writer can leave a partial line.
    }
    if (job.schema !== "fleetjobs/job@1" || job.state !== "done") continue
    rows.push({
      ...summary(job), endedAt: ms(job.endedAt), failed: job.exit !== 0,
      remote: job.attempts.some(a => a.where !== "local"), retried: job.attempts.length > 1,
    })
  }
  return rows
}

// Status only includes ten minutes of completions. Rotated logs are immutable.
const rolled = new Map()
function history(dir, since) {
  if (!existsSync(dir)) return []
  const rows = []
  const keep = new Set()
  for (const name of readdirSync(dir)) {
    const roll = /^jobs\.jsonl\.(\d+)-\d+$/.exec(name)
    if (name !== "jobs.jsonl" && (!roll || ms(Number(roll[1])) < since)) continue
    const file = join(dir, name)
    const jobs = rolled.get(file) ?? readFinished(file)
    if (roll) {
      keep.add(file)
      rolled.set(file, jobs)
    }
    for (const row of jobs) if (row.endedAt >= since) rows.push(row)
  }
  for (const file of rolled.keys()) if (!keep.has(file)) rolled.delete(file)
  return rows.sort((a, b) => b.endedAt - a.endedAt)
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
    const { project, lane, startedAt, submittedAt, endedAt } = row
    const day = utcDay(endedAt)
    const key = day + lane
    if (!days.has(key)) days.set(key, {
      day, lane, count: 0, waitMs: 0, runMs: 0, waitedLonger: 0, failed: 0, retried: 0, remote: 0, neverStarted: 0,
    })
    const totals = days.get(key)
    if (startedAt == null) {
      totals.neverStarted++
      continue
    }
    const wait = startedAt - submittedAt
    const run = endedAt - startedAt
    if (!projects.has(project)) projects.set(project, { project, count: 0, waitMs: 0, runMs: 0 })
    for (const group of [totals, projects.get(project)]) {
      group.count++
      group.waitMs += wait
      group.runMs += run
    }
    if (wait > run) totals.waitedLonger++
    if (row.failed) totals.failed++
    if (row.retried) totals.retried++
    if (row.remote) totals.remote++
  }
  return {
    reportedAt: now, queue, liveCount: live.length, recent: rows.slice(0, 20), days: [...days.values()],
    projects: [...projects.values()].sort((a, b) => b.runMs - a.runMs).slice(0, 10),
  }
}
