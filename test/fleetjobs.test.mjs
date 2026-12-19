import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { jobReport } from "../cli/src/fleetjobs.mjs"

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

test("job sharing checks the pairing, persists independently, and clears without a library sync", async t => {
  const { main } = await import("../cli/src/main.mjs")
  const home = mkdtempSync(join(tmpdir(), "everyplace-job-consent-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const pair = token => writeFileSync(join(home, "config.json"), JSON.stringify({
    server: "https://example.test", token, machineId: "mc_test", workspaceId: "ws_test",
  }))
  pair("first")
  writeFileSync(join(home, "fj"), `#!/bin/sh\necho '{"schema":"fleetjobs/status@1","jobs":[]}'`, { mode: 0o700 })
  const env = { EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: home, PATH: home, FLEETJOBS_DIR: home }
  const run = (...args) => main(["sync", ...args], { env, log: () => {} })
  const reports = []
  let syncs = 0
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.pathname === "/api/device/sync") {
      syncs++
      return Response.json({ revision: 1 })
    }
    assert.equal(url.pathname, "/api/device/jobs")
    const body = JSON.parse(init.body)
    if (body.epoch === true) return Response.json({ epoch: 1 })
    reports.push(body)
    return Response.json({ ok: true })
  })
  await assert.rejects(run("--share-jobs", "--server", "https://example.test", "--workspace", "wrong"), /does not match/)
  await run("--no-share-jobs")
  reports.length = 0
  await run("--jobs")
  assert.equal(reports.length, 0)
  const before = syncs
  assert.equal(await run("--share-jobs"), 0)
  assert.equal(syncs, before)
  assert.equal(reports[0].epoch, 1)
  await run()
  assert.equal(reports.length, 2)
  const after = syncs
  await run("--no-share-jobs")
  assert.equal(syncs, after)
  assert.deepEqual(reports.at(-1), { clear: true })
  await run()
  assert.equal(reports.length, 3)
  await run("--share-jobs")
  pair("second")
  await run()
  // A new pairing starts with sharing on.
  assert.equal(reports.length, 5)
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
  const secondLine = JSON.stringify(second)
  // Start with one complete line plus a partial second line.
  writeFileSync(file, JSON.stringify(first) + "\n" + secondLine.slice(0, 20))
  assert.equal((await jobReport(home, env, now)).recent.length, 1)
  // Unchanged cache hit returns the same count.
  assert.equal((await jobReport(home, env, now)).recent.length, 1)
  // Completing the partial line + appending a third line parses both incrementally.
  appendFileSync(file, secondLine.slice(20) + "\n" + JSON.stringify(third) + "\n")
  assert.equal((await jobReport(home, env, now)).recent.length, 3)
  // Truncating resets the cached offset cleanly.
  writeFileSync(file, JSON.stringify(first) + "\n")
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
