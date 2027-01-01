import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { jobHistory, jobReport } from "../cli/src/fleetjobs.mjs"

const now = Date.parse("2026-12-14T12:00Z")
const end = now / 1000
const job = {
  schema: "fleetjobs/job@1", id: "private-id", lane: "heavy", cwd: "/private/path/app",
  env: { KEY: "private-token" }, argv: ["private-command"], submittedAt: end - 10,
  state: "done", startedAt: end - 2, endedAt: end, exit: 1, where: "local",
  attempts: [{ where: "private-host", exit: 1 }, { where: "local", exit: 1 }],
}

test("shares a bounded queue and seven UTC days from rolled logs without command data", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-jobs-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { PATH: home, FLEETJOBS_DIR: home }
  mkdirSync(join(home, "log"))
  const file = join(home, "log/jobs.jsonl")
  const active = { ...job, state: "running", where: "private-host", estimate: 20 }
  const queued = { ...job, state: "queued", startedAt: undefined, lane: "light" }
  const status = { schema: "fleetjobs/status@1", jobs: [queued, active, job] }
  writeFileSync(join(home, "fj"), `#!/bin/sh\n[ "$*" = "status --json" ] || exit 1\necho '${JSON.stringify(status)}'`, { mode: 0o700 })
  writeFileSync(file, JSON.stringify(job) + "\n{")
  writeFileSync(file + "." + end + "-1", [
    { ...job, id: "2", endedAt: end - 7 * 86400 },
    { ...job, id: "3", submittedAt: end - 4, startedAt: end - 3, exit: 0, attempts: [] },
    { ...job, id: "4", startedAt: undefined },
  ].map(row => JSON.stringify(row)).join("\n"))
  const report = await jobReport(home, env, now)
  assert.doesNotMatch(JSON.stringify(report), /private|argv|cwd|env/)
  assert.equal(report.queue.length, 2)
  assert.equal(report.queue[0].startedAt, undefined)
  assert.equal(report.queue[1].startedAt, now - 2000)
  assert.equal(report.queue[1].remote, true)
  assert.equal(report.queue[1].estimateMs, 20000)
  assert.equal(report.recent.length, 3)
  assert.deepEqual(report.days, [{
    day: "2026-12-14", lane: "heavy", count: 2, waitMs: 9000, runMs: 5000,
    waitedLonger: 1, failed: 1, retried: 1, remote: 1, neverStarted: 1,
  }])
  assert.deepEqual(report.projects, [{ project: "app", runMs: 5000, waitMs: 9000, count: 2 }])
  assert.deepEqual(await jobReport(home, env, now), report)
})

test("ranks checkout roots and keeps earlier attempts out of queue time", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-job-timing-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { PATH: home, FLEETJOBS_DIR: home }
  mkdirSync(join(home, "log"))
  const retry = {
    ...job, worktree: "/private/checkout", cwd: "/private/checkout/apps/web",
    submittedAt: end - 105, startedAt: end - 10,
    attempts: [{ where: "private-host", seconds: 90, exit: 1 }, { where: "local", seconds: 10, exit: 1 }],
  }
  const local = {
    ...job, worktree: retry.worktree, cwd: "/private/checkout/packages/api", exit: 0,
    attempts: [{ where: "local", seconds: 2, exit: 0 }],
  }
  const status = { schema: "fleetjobs/status@1", jobs: [{ ...retry, state: "running" }] }
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '${JSON.stringify(status)}'`, { mode: 0o700 })
  writeFileSync(join(home, "log/jobs.jsonl"), [retry, local].map(row => JSON.stringify(row)).join("\n"))
  const report = await jobReport(home, env, now)
  assert.deepEqual(report.days, [{
    day: "2026-12-14", lane: "heavy", count: 2, waitMs: 13_000, runMs: 102_000,
    waitedLonger: 1, failed: 1, retried: 1, remote: 1, neverStarted: 0,
  }])
  assert.deepEqual(report.projects, [{ project: "checkout", count: 2, runMs: 102_000, waitMs: 13_000 }])
  assert.equal(report.queue[0].project, "checkout")
  const recentRetry = report.recent.find(row => row.retried)
  assert.equal(recentRetry.runMs, 100_000)
  assert.equal(recentRetry.endedAt - recentRetry.submittedAt - recentRetry.runMs, 5_000)
  assert.doesNotMatch(JSON.stringify(report), /private|worktree|attempts/)
})

test("rescans if the active fleetjobs log rotates after listing", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-job-rotation-"))
  const dir = join(home, "log")
  const active = join(dir, "jobs.jsonl")
  mkdirSync(dir)
  writeFileSync(active, JSON.stringify(job) + "\n")
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '{"schema":"fleetjobs/status@1","jobs":[]}'`, { mode: 0o700 })
  const list = fs.readdirSync
  let rotated = false
  const mock = t.mock.method(fs, "readdirSync", path => {
    const names = list(path)
    if (path === dir && !rotated) {
      renameSync(active, `${active}.${end}-1`)
      writeFileSync(active, "")
      rotated = true
    }
    return names
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
    rmSync(home, { recursive: true, force: true })
  })
  const report = await jobReport(home, { PATH: home, FLEETJOBS_DIR: home }, now)
  assert.equal(report.recent.length, 1)
})

test("incremental active jobs.jsonl reading handles appends, partial lines, truncation and rotation", async t => {
  const { appendFileSync } = await import("node:fs")
  const home = mkdtempSync(join(tmpdir(), "everyplace-job-inc-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, "log")
  const file = join(dir, "jobs.jsonl")
  mkdirSync(dir)
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '{"schema":"fleetjobs/status@1","jobs":[]}'`, { mode: 0o700 })
  const env = { PATH: home, FLEETJOBS_DIR: home }
  const first = { ...job, id: "1", exit: 0, attempts: [{ where: "local", seconds: 2, exit: 0 }] }
  const second = { ...job, id: "2", exit: 0, endedAt: end + 1, attempts: [{ where: "local", seconds: 3, exit: 0 }] }
  const third = { ...job, id: "3", exit: 0, endedAt: end + 2, attempts: [{ where: "local", seconds: 4, exit: 0 }] }
  const firstLine = JSON.stringify(first) + "\n"
  const secondLine = JSON.stringify(second)
  // Start with one complete line plus a partial second line.
  writeFileSync(file, firstLine + secondLine.slice(0, 20))
  assert.equal((await jobReport(home, env, now)).recent.length, 1)
  // Unchanged cache hit returns the same count.
  assert.equal((await jobReport(home, env, now)).recent.length, 1)
  // Completing the partial line + appending a third line parses both incrementally.
  appendFileSync(file, secondLine.slice(20) + "\n" + JSON.stringify(third) + "\n")
  // Fail the fingerprint read after parsing the append. A retry must count each job once.
  const read = fs.readSync
  let readAppend = false
  const mock = t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
    if (readAppend) throw Object.assign(new Error("read failed"), { code: "EIO" })
    if (position === Buffer.byteLength(firstLine)) readAppend = true
    return read(fd, buffer, offset, length, position)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(jobReport(home, env, now), { code: "EIO" })
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
  assert.equal((await jobReport(home, env, now)).recent.length, 3)
  // Truncating resets the cached offset cleanly.
  writeFileSync(file, firstLine)
  assert.equal((await jobReport(home, env, now)).recent.length, 1)
  // Replacing in-place on the same inode with larger, different content resets instead of keeping old rows.
  const replacementA = { ...job, id: "rep-a", cwd: "/private/path/beta", exit: 0, endedAt: end + 3, attempts: [{ where: "local", seconds: 2, exit: 0 }] }
  const replacementB = { ...job, id: "rep-b", cwd: "/private/path/gamma", exit: 0, endedAt: end + 4, attempts: [{ where: "local", seconds: 3, exit: 0 }] }
  writeFileSync(file, [replacementA, replacementB].map(row => JSON.stringify(row)).join("\n") + "\n")
  const replaced = await jobReport(home, env, now)
  assert.deepEqual(replaced.recent.map(r => r.project).sort(), ["beta", "gamma"])
  // Rotating to a rolled file and recreating active keeps both without duplication.
  renameSync(file, `${file}.${end}-1`)
  writeFileSync(file, JSON.stringify(third) + "\n")
  assert.equal((await jobReport(home, env, now)).recent.length, 3)
})

test("caches per-day buckets and project labels across warm polls and appends", async t => {
  const { appendFileSync } = await import("node:fs")
  const home = mkdtempSync(join(tmpdir(), "everyplace-job-cache-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, "log")
  const active = join(dir, "jobs.jsonl")
  mkdirSync(dir)
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '{"schema":"fleetjobs/status@1","jobs":[]}'`, { mode: 0o700 })
  const env = { PATH: home, FLEETJOBS_DIR: home }
  const secretCwd = "/private/ghp_123456789012345678901234567890123456"
  const rolledRows = []
  for (let i = 0; i < 400; i++) {
    const endedAt = end - (i % 3) * 86400 - i
    rolledRows.push({
      ...job, id: `r-${i}`, lane: i % 2 ? "light" : "heavy",
      cwd: i % 10 === 0 ? secretCwd : `/private/path/proj-${i % 4}`,
      submittedAt: endedAt - 20, startedAt: endedAt - 10, endedAt, exit: 0,
      attempts: [{ where: "local", seconds: 10, exit: 0 }],
    })
  }
  writeFileSync(`${active}.${end}-1`, rolledRows.map(r => JSON.stringify(r)).join("\n") + "\n")
  writeFileSync(active, JSON.stringify({ ...job, id: "a-0", cwd: "/private/path/.env", exit: 0, attempts: [{ where: "local", seconds: 2, exit: 0 }] }) + "\n")

  const first = await jobReport(home, env, now)
  assert.doesNotMatch(JSON.stringify(first), /ghp_|\.env/)
  assert.ok(first.projects.some(p => p.project === "other"))

  const toISO = t.mock.method(Date.prototype, "toISOString")
  const warm = await jobReport(home, env, now)
  assert.deepStrictEqual(warm, first)
  assert.ok(toISO.mock.callCount() <= 5, `expected cached day buckets on warm poll, got ${toISO.mock.callCount()} toISOString calls`)

  toISO.mock.resetCalls()
  appendFileSync(active, JSON.stringify({ ...job, id: "a-1", cwd: "/private/path/proj-0", endedAt: end + 5, exit: 0, attempts: [{ where: "local", seconds: 2, exit: 0 }] }) + "\n")
  const afterAppend = await jobReport(home, env, now)
  assert.equal(afterAppend.recent[0].endedAt, (end + 5) * 1000)
  assert.ok(toISO.mock.callCount() <= 5, `expected incremental day bucket update on append, got ${toISO.mock.callCount()} toISOString calls`)
})

test("preserves equal-endedAt tie-breaking, handles non-midnight since, corrupt endedAt, and >512 unique cwds", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-job-edge-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, "log")
  const active = join(dir, "jobs.jsonl")
  mkdirSync(dir)
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '{"schema":"fleetjobs/status@1","jobs":[]}'`, { mode: 0o700 })
  const env = { PATH: home, FLEETJOBS_DIR: home }

  // 25 rows with identical endedAt across rolled + active, plus a corrupt endedAt row and a row earlier the same UTC day.
  const earlierSameDay = end - 3600
  const rolledLines = [
    { ...job, id: "bad", endedAt: "not-a-number" },
    { ...job, id: "early-rolled", cwd: "/private/path/early-proj", submittedAt: earlierSameDay - 10, startedAt: earlierSameDay - 5, endedAt: earlierSameDay, exit: 0, attempts: [{ where: "local", seconds: 5 }] },
  ]
  for (let i = 0; i < 15; i++) {
    rolledLines.push({
      ...job, id: `tie-r-${i}`, cwd: `/private/path/tie-r-${String(i).padStart(2, "0")}`,
      submittedAt: end - 10, startedAt: end - 2, endedAt: end, exit: 0,
      attempts: [{ where: "local", seconds: 2 }],
    })
  }
  const activeLines = [
    { ...job, id: "early-active", cwd: "/private/path/early-active", submittedAt: earlierSameDay - 10, startedAt: earlierSameDay - 5, endedAt: earlierSameDay, exit: 0, attempts: [{ where: "local", seconds: 5 }] },
  ]
  for (let i = 0; i < 10; i++) {
    activeLines.push({
      ...job, id: `tie-a-${i}`, cwd: `/private/path/tie-a-${String(i).padStart(2, "0")}`,
      submittedAt: end - 10, startedAt: end - 2, endedAt: end, exit: 0,
      attempts: [{ where: "local", seconds: 2 }],
    })
  }
  writeFileSync(`${active}.${end}-1`, rolledLines.map(r => JSON.stringify(r)).join("\n") + "\n")
  writeFileSync(active, activeLines.map(r => JSON.stringify(r)).join("\n") + "\n")

  // Midnight report includes both early rows and keeps the first 20 tied rows in exact file order.
  const full = await jobReport(home, env, now)
  assert.equal(full.recent.length, 20)
  // Order of rolled vs active depends on readdirSync; check relative order within each file and exact total count.
  const names = full.recent.map(r => r.project)
  const rolledPart = names.filter(n => n.startsWith("tie-r-"))
  const activePart = names.filter(n => n.startsWith("tie-a-"))
  assert.deepEqual(rolledPart, [...rolledPart].sort())
  assert.deepEqual(activePart, [...activePart].sort())
  assert.equal(rolledPart.length + activePart.length, 20)
  assert.equal(full.days[0].count, 27)

  // Non-midnight cutoff splitting the UTC day excludes both early rows in rolled and active files.
  const midCutoff = (earlierSameDay + 60) * 1000
  const partial = jobHistory(dir, midCutoff)
  assert.equal(partial.days.length, 1)
  assert.equal(partial.days[0].count, 25)
  assert.ok(!partial.projects.some(p => p.project === "early-proj" || p.project === "early-active"))
  // Subsequent midnight report still returns all 27 rows from the intact bucket cache.
  assert.equal((await jobReport(home, env, now)).days[0].count, 27)

  // Exceeding the 512-entry projectLabel memo cache still labels and redacts secrets cleanly.
  const manyLines = []
  for (let i = 0; i < 530; i++) {
    manyLines.push({
      ...job, id: `m-${i}`, cwd: i === 525 ? "/private/ghp_123456789012345678901234567890123456" : `/private/path/uniq-${i}`,
      endedAt: end + 10 + i, exit: 0, attempts: [{ where: "local", seconds: 1 }],
    })
  }
  writeFileSync(active, manyLines.map(r => JSON.stringify(r)).join("\n") + "\n")
  const manyReport = await jobReport(home, env, now)
  assert.doesNotMatch(JSON.stringify(manyReport), /ghp_/)
  assert.equal(manyReport.recent.find(r => r.endedAt === (end + 10 + 525) * 1000).project, "other")
  assert.equal(manyReport.recent[0].project, "uniq-529")
})

test("skips log lines that hold no finished job object", t => {
  const dir = mkdtempSync(join(tmpdir(), "everyplace-job-null-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const good = JSON.stringify(job)
  const { attempts: _, ...noAttempts } = job
  const bad = [
    null, 42, "text", [], noAttempts,
    { ...job, lane: { toString: null } }, { ...job, lane: "unknown" }, { ...job, lane: undefined },
    { ...job, submittedAt: now - 10_000, startedAt: now - 2000, endedAt: now },
    { ...job, endedAt: end + 601 },
    { ...job, submittedAt: -1 },
    { ...job, endedAt: 10_000_000_000_000 },
    { ...job, submittedAt: undefined }, { ...job, submittedAt: null }, { ...job, submittedAt: -10_000_000_000_000 },
    { ...job, startedAt: "invalid" }, { ...job, startedAt: end - 11 }, { ...job, startedAt: end + 1 },
    { ...job, submittedAt: end + 1, startedAt: undefined },
    ...[null, {}, [null], [42], [[]]].map(attempts => ({ ...job, attempts })),
  ].map(row => JSON.stringify(row))
  writeFileSync(join(dir, "jobs.jsonl"), [...bad, good].join("\n") + "\nnull")
  writeFileSync(join(dir, `jobs.jsonl.${end}-1`), [good, ...bad].join("\n"))
  const { recent, days } = jobHistory(dir, 0, now)
  assert.equal(recent.length, 2)
  assert.deepEqual(days.map(day => [day.runMs, day.waitMs]), [[4000, 16000]])
  assert.deepEqual(days.map(day => [day.count, day.failed, day.retried]), [[2, 2, 2]])
  // Both cached logs now include the near-future job, but still exclude millisecond timestamps.
  assert.equal(jobHistory(dir, 0, now + 1000).recent.length, 4)
})

test("clock skew cannot extend the seven-day report into tomorrow", async t => {
  const home = mkdtempSync(join(tmpdir(), "everyplace-jobs-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '{"schema":"fleetjobs/status@1","jobs":[]}'`, { mode: 0o700 })
  mkdirSync(join(home, "log"))
  const midnight = Date.parse("2026-12-15T00:00Z")
  const rows = []
  for (let day = 0; day <= 7; day++) {
    const endedAt = midnight / 1000 - day * 86400
    for (const lane of ["heavy", "light"]) {
      rows.push(JSON.stringify({ ...job, lane, submittedAt: endedAt - 10, startedAt: endedAt - 2, endedAt }))
    }
  }
  writeFileSync(join(home, "log/jobs.jsonl"), rows.join("\n") + "\n")
  const env = { PATH: home, FLEETJOBS_DIR: home }
  const report = await jobReport(home, env, midnight - 5 * 60_000)
  assert.equal(report.days.length, 14)
  assert.ok(report.days.every(row => row.day < "2026-12-15"))
})
