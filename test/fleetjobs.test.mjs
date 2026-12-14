import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
  assert.equal(reports.length, 4)
})
