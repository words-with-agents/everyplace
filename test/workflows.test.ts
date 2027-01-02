import assert from "node:assert/strict"
import { test } from "node:test"
import { safeParse } from "valibot"
import { everyplaceWorkflows } from "../server/databases/default/everyplace.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { WorkflowBody } from "../server/utils/everyplace-schemas.ts"
import { removeMachine, restrictToSkillsFromToken, type Db } from "../server/utils/everyplace.ts"
import { setAgentUsageAccess } from "../server/utils/usage.ts"
import { saveWorkflowsFromToken, workspaceWorkflows } from "../server/utils/workflows.ts"
import { privateWorkspaces, testDb, pairComputer, byId } from "./helpers.ts"

const now = Date.parse("2026-12-10T12:00Z")
const day = "2026-12-10"
const row = {
  source: "executor", intent: "publish", actor: "agent", server: "docs", tool: "publish",
  runs: 1, attempts: 2, failures: 1, failedRuns: 1, recoveredRuns: 1, unknown: 0, skipped: 0, repeatedRuns: 1,
  confirmed: 1, pending: 0, unattributed: 0, emptySearches: 0, toolErrors: 1, transportErrors: 0, durationMs: 200,
} as const
const snapshot = (updatedAt = now, rows: (typeof row)[] = [row]) => ({ day, updatedAt, workflows: { version: 1 as const, rows } })

async function pair(db: Db, id: string, name: string) {
  return (await pairComputer(db, "owner", id, name)).machineId
}

test("workflow upload accepts only bounded, distinct dimensions and coherent counters", () => {
  const valid = snapshot()
  assert.ok(safeParse(WorkflowBody, valid).success)
  assert.ok(safeParse(WorkflowBody, { ...snapshot(now, []), emptyDays: ["2026-12-09"] }).success)
  for (const body of [
    { ...valid, day: "2026-02-31" }, { ...valid, machineId: "private" }, { ...valid, emptyDays: ["2026-12-09"] },
    { ...snapshot(now, []), emptyDays: [day] }, { ...valid, workflows: { version: 2, rows: [] } },
    snapshot(now, [row, row]), { ...valid, workflows: { version: 1, rows: Array.from({ length: 513 }, (_, i) => ({ ...row, tool: "t" + i })) } },
    ...[{ session: "raw" }, { source: "unknown" }, { actor: "raw" }, { intent: "raw" }, { server: "https://private" },
      { tool: "ghp_private" }, { attempts: -1 }, { confirmed: 2 }, { repeatedRuns: 2 }, { recoveredRuns: 2 },
      { durationMs: 1.5 }, { transportErrors: 1 }].map(fields => snapshot(now, [{ ...row, ...fields } as typeof row])),
  ]) assert.equal(safeParse(WorkflowBody, body).success, false, JSON.stringify(body))
})

test("empty days replace only older snapshots, expire after 90 days and leave with the machine", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const id = ws!.id
  const machine = await pair(db, id, "Studio")
  const send = (body: Parameters<typeof saveWorkflowsFromToken>[2]) => saveWorkflowsFromToken(db, byId(machine), body, now)
  assert.deepEqual(await send(snapshot()), { stored: true })
  assert.deepEqual(await send(snapshot(now - 1, [])), { stored: false })
  assert.deepEqual(await send(snapshot(now, [])), { stored: false })
  assert.equal((await db.select().from(everyplaceWorkflows))[0]!.rows.length, 1)
  await assert.rejects(send({ ...snapshot(now, []), emptyDays: ["2026-01-01"] }), { status: 422 })
  await assert.rejects(send(snapshot(now + 600_000)), { status: 422 })
  const emptyDays = Array.from({ length: 89 }, (_, i) => new Date(now - (i + 1) * 86_400_000).toISOString().slice(0, 10))
  assert.deepEqual(await send({ ...snapshot(now + 1, []), emptyDays }), { stored: true })
  assert.equal((await db.select().from(everyplaceWorkflows)).length, 90)
  assert.deepEqual(await send(snapshot()), { stored: false })
  assert.deepEqual((await db.select().from(everyplaceWorkflows)).flatMap(d => d.rows), [])
  await saveWorkflowsFromToken(db, byId(machine), snapshot(now + 86_400_000), now + 86_400_000)
  assert.equal((await db.select().from(everyplaceWorkflows)).length, 89)
  await removeMachine(db, "owner", id, machine)
  assert.deepEqual(await db.select().from(everyplaceWorkflows), [])
})

test("only paired computers in the granted workspace contribute, including empty days for coverage", async () => {
  const db = testDb()
  const [ws, work] = await privateWorkspaces(db, "owner")
  const id = ws!.id
  const laptop = await pair(db, id, "Laptop")
  const studio = await pair(db, id, "Studio")
  const other = await pair(db, work!.id, "Other")
  for (const machine of [laptop, other]) await saveWorkflowsFromToken(db, byId(machine), snapshot(), now)
  const read = (user = "owner") => workspaceWorkflows(db, user, "get_workflows", { id, days: 1 }, now)
  await setAgentAccess(db, "owner", id, "read")
  await assert.rejects(read(), { status: 404 })
  await setAgentUsageAccess(db, "owner", id, true)
  await assert.rejects(read("stranger"), { status: 404 })
  const report = await read()
  assert.deepEqual(report.rows, [row])
  assert.equal(report.coverage.expectedMachines, 2)
  assert.equal(report.coverage.reportingMachines, 1)
  assert.equal(report.coverage.completeDays, 0)
  assert.ok(!JSON.stringify(report).includes(laptop))
  await saveWorkflowsFromToken(db, byId(studio), snapshot(now, []), now)
  assert.equal((await read()).coverage.completeDays, 1)
  await restrictToSkillsFromToken(db, byId(laptop))
  assert.equal((await read()).coverage.expectedMachines, 1)
  assert.deepEqual((await read()).rows, [])
  await setAgentAccess(db, "owner", id, "off")
  await assert.rejects(read(), { status: 404 })
})
