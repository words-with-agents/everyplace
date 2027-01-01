import assert from "node:assert/strict"
import { test } from "node:test"
import { safeParse } from "valibot"
import { createWorkspace, getWorkspace, removeMachine } from "../server/utils/everyplace.ts"
import { JobsBody } from "../server/utils/everyplace-schemas.ts"
import { saveJobsFromToken, workspaceJobs } from "../server/utils/jobs.ts"
import { testDb, pairComputer, byId } from "./helpers.ts"

const now = Date.now()
const row = { project: "app", lane: "heavy", submittedAt: now - 1000, remote: false } as const
const report = { reportedAt: now, liveCount: 1, queue: [row], recent: [], days: [], projects: [] }

test("job reports reject paths, commands, excess rows and invalid timestamps", () => {
  const valid = { epoch: 0, report }
  assert.ok(safeParse(JobsBody, valid).success)
  for (const queue of [[{ ...row, project: "/private/app" }], [{ ...row, argv: ["pwd"] }],
    [{ ...row, startedAt: now - 2000 }], Array(101).fill(row)])
    assert.equal(safeParse(JobsBody, { ...valid, report: { ...report, queue } }).success, false)
  const retry = { ...row, startedAt: now - 100, endedAt: now, retried: true, failed: false }
  for (const runMs of [undefined, 800])
    assert.ok(safeParse(JobsBody, { ...valid, report: { ...report, recent: [{ ...retry, runMs }] } }).success)
  assert.equal(safeParse(JobsBody, { ...valid, report: { ...report, recent: [{ ...retry, runMs: 1001 }] } }).success, false)
})

test("job snapshots are scoped to a pairing and cannot return after clearing", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const { id: other } = await createWorkspace(db, "owner", "Work")
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  const read = () => workspaceJobs(db, "owner", id, now)
  const sharing = async () => (await getWorkspace(db, "owner", id)).machines[0]!.sharesJobs
  assert.equal(await sharing(), false)
  assert.deepEqual(await saveJobsFromToken(db, byId(machineId), { epoch: true }, now), { epoch: 0 })
  const body = { epoch: 0, report }
  await saveJobsFromToken(db, byId(machineId), body, now)
  assert.equal(await sharing(), true)
  await saveJobsFromToken(db, byId(machineId), { epoch: 0, report: { ...report, reportedAt: now - 500, queue: [], liveCount: 0 } }, now)
  assert.deepEqual(await read(), [{ machineId, ...report }])
  await assert.rejects(workspaceJobs(db, "stranger", id, now), { status: 404 })
  assert.deepEqual(await workspaceJobs(db, "owner", other, now), [])
  assert.deepEqual(await workspaceJobs(db, "owner", id, now + 8 * 86400000), [])
  await saveJobsFromToken(db, byId(machineId), { clear: true }, now)
  assert.equal(await sharing(), false)
  await assert.rejects(saveJobsFromToken(db, byId(machineId), body, now), { status: 409 })
  assert.deepEqual(await read(), [])
  await saveJobsFromToken(db, byId(machineId), { epoch: 1, report }, now)
  await removeMachine(db, "owner", id, machineId)
  assert.deepEqual(await read(), [])
})

test("averages weight each completed job and keep heavy and light history separate", async () => {
  const { jobUsage } = await import("../shared/jobs.ts")
  const day = new Date(now).toISOString().slice(0, 10)
  const heavy = { day, lane: "heavy", count: 2, waitMs: 2000, runMs: 1000, waitedLonger: 2, failed: 0, remote: 0, retried: 0, neverStarted: 1 } as const
  const machines = [
    { ...report, machineId: "a", days: [heavy, { ...heavy, lane: "light" as const, count: 1, waitMs: 100 }] },
    { ...report, machineId: "b", days: [{ ...heavy, count: 3, waitMs: 8000 }, { ...heavy, day: "2000-01-01" }] },
  ]
  const result = jobUsage(machines, "heavy", now)
  assert.equal(result.wait, 2000)
  assert.equal(result.days.length, 7)
  assert.equal(result.days.at(-1)?.wait, 2000)
  assert.equal(result.days[0]?.wait, null)
  assert.equal(jobUsage(machines, "", now).count, 6)
})
