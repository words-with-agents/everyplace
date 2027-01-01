import assert from "node:assert/strict"
import { test } from "node:test"
import { safeParse } from "valibot"
import { directLimitations, everyplaceLimitations } from "../server/databases/default/everyplace.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { LimitationBody } from "../server/utils/everyplace-schemas.ts"
import { removeMachine, restrictToSkillsFromToken } from "../server/utils/everyplace.ts"
import { saveWorkflowsFromToken } from "../server/utils/workflows.ts"
import { clearLimitations, contributeLimitations, productLimitations, reportLimitation, saveLimitationsFromToken, workspaceLimitations } from "../server/utils/limitations.ts"
import { setAgentUsageAccess } from "../server/utils/usage.ts"
import { privateWorkspaces, testDb, pairComputer, byId } from "./helpers.ts"

const now = Date.parse("2026-12-10T12:00Z")
const report = { feedback_type: "issue", tool_name: "drop.publish", summary: "Cannot preview", task_completed: false } as const

test("direct reports need both grants, age out and can be erased only by their owner", async () => {
  const db = testDb()
  const [first, second] = await privateWorkspaces(db, "owner")
  const id = first!.id
  const send = (user = "owner", at = now) => reportLimitation(db, user, id, report, at)
  await setAgentAccess(db, "owner", id, "publish")
  await assert.rejects(send(), { status: 404 })
  await setAgentUsageAccess(db, "owner", id, true)
  await assert.rejects(send("stranger"), { status: 404 })
  await send()
  await send("owner", now + 90 * 86_400_000)
  await db.run("CREATE TRIGGER reject_report BEFORE INSERT ON direct_limitations BEGIN SELECT RAISE(FAIL, 'private query'); END")
  await assert.rejects(send(), { status: 500, message: "Could not save the report." })
  await db.run("DROP TRIGGER reject_report")
  await setAgentAccess(db, "owner", id, "read")
  await assert.rejects(send(), { status: 404 })
  await assert.rejects(clearLimitations(db, "stranger", id), { status: 404 })
  await clearLimitations(db, "owner", second!.id)
  const rows = await db.select().from(directLimitations)
  assert.deepEqual(rows.map(({ at, report }) => ({ at, report })), [{ at: now + 90 * 86_400_000, report }])
  await clearLimitations(db, "owner", id)
  assert.deepEqual(await db.select().from(directLimitations), [])
})

const day = "2026-12-10"
const row = { server: "drop", tool: "publish", feedback_type: "issue" as const, reports: 2, completed: 1, blocked: 0 }
const snapshot = (updatedAt = now, rows = [row]) => ({ day, updatedAt, limitations: { version: 1 as const, rows } })

test("limitation uploads accept only bounded daily counts, including tombstones", () => {
  const valid = snapshot()
  assert.ok(safeParse(LimitationBody, valid).success)
  const masked = { ...row, server: null, tool: null }
  assert.ok(safeParse(LimitationBody, { ...valid, limitations: { version: 1, rows: [masked] } }).success)
  assert.ok(safeParse(LimitationBody, { ...snapshot(now, []), emptyDays: ["2026-12-09"] }).success)
  for (const body of [
    { ...valid, day: "2026-02-31" }, { ...valid, summary: "private" }, { ...valid, emptyDays: ["2026-12-09"] },
    { ...snapshot(now, []), emptyDays: [day] }, { ...valid, limitations: { version: 2, rows: [] } },
    snapshot(now, [row, row]), snapshot(now, Array.from({ length: 513 }, (_, i) => ({ ...row, tool: "t" + i }))),
    ...[{ summary: "private" }, { feedback_type: "unknown" }, { server: "https://private" }, { tool: "ghp_private" },
      { server: null }, { tool: null }, { reports: 1.5 }, { blocked: 2 }, { completed: -1 }].map(fields => ({ ...valid, limitations: { version: 1, rows: [{ ...row, ...fields }] } })),
  ]) assert.equal(safeParse(LimitationBody, body).success, false, JSON.stringify(body))
})

test("machine summaries mix with direct reports and observed workflows without linking them", async () => {
  const db = testDb()
  const [first, second] = await privateWorkspaces(db, "owner")
  const id = first!.id
  const pair = async (workspace: string) => (await pairComputer(db, "owner", workspace, "Laptop")).machineId
  const machine = await pair(id)
  const other = await pair(second!.id)
  const send = (body: Parameters<typeof saveLimitationsFromToken>[2]) => saveLimitationsFromToken(db, byId(machine), body, now)
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, true)
  await reportLimitation(db, "owner", id, report, now)
  assert.deepEqual(await saveLimitationsFromToken(db, byId(other), snapshot(), now), { stored: true })
  assert.deepEqual(await send(snapshot()), { stored: true })
  await saveWorkflowsFromToken(db, byId(machine), { day, updatedAt: now, workflows: { version: 1, rows: [{
    source: "gateway", intent: "publish", actor: "agent", server: "drop", tool: "publish",
    runs: 1, attempts: 1, failures: 1, failedRuns: 1, recoveredRuns: 0, repeatedRuns: 0, skipped: 0,
    confirmed: 0, pending: 0, unknown: 0, unattributed: 0, emptySearches: 0, toolErrors: 1, transportErrors: 0, durationMs: 200,
  }] } }, now)
  const read = () => workspaceLimitations(db, "owner", { id, days: 1, server: "drop", includeDetails: true }, now)
  const result = await read()
  assert.equal(result.coverage.reportingMachines, 1)
  assert.equal(result.rows[0].reports, 3)
  assert.equal(result.rows[0].blocked, 1)
  assert.equal(result.rows[0].examples.length, 1)
  assert.equal(result.observed.rows[0].failedRuns, 1)
  assert.ok(!JSON.stringify(result).includes(machine))
  await assert.rejects(send(snapshot(now + 600_000)), { status: 422 })
  assert.deepEqual(await send({ ...snapshot(now + 1, []), emptyDays: ["2026-12-09"] }), { stored: true })
  assert.deepEqual(await send(snapshot()), { stored: false })
  assert.equal((await read()).rows[0].reports, 1)
  await restrictToSkillsFromToken(db, byId(machine))
  await assert.rejects(send(snapshot(now + 2)), { status: 403 })
  assert.ok((await db.select().from(everyplaceLimitations)).every(item => item.updatedAt < now + 2))
  assert.equal((await read()).coverage.expectedMachines, 0)
  await removeMachine(db, "owner", id, machine)
  const saved = await db.select().from(everyplaceLimitations)
  assert.deepEqual(saved.map(item => item.machineId), [other])
})

test("product admins receive only counts the owner contributed, with withdrawal and deletion", async () => {
  const db = testDb()
  const tool = "everyplace.search"
  const first = (await privateWorkspaces(db, "first"))[0]!.id
  const second = (await privateWorkspaces(db, "second"))[0]!.id
  const share = (user: string, id: string, enabled: boolean) => contributeLimitations(db, user, { id, tool, enabled })
  const read = () => productLimitations(db, {}, now)
  for (const [user, id] of [["first", first], ["second", second]] as const) {
    await setAgentAccess(db, user, id, "publish")
    await setAgentUsageAccess(db, user, id, true)
    await reportLimitation(db, user, id, { ...report, tool_name: tool, details: "private details" }, now)
    await reportLimitation(db, user, id, { ...report, tool_name: "everyplace.call" }, now)
    await reportLimitation(db, user, id, { ...report, tool_name: tool }, now - 8 * 86_400_000)
  }
  const machine = await pairComputer(db, "first", first, "Laptop")
  await saveLimitationsFromToken(db, byId(machine.machineId), snapshot(now, [{ ...row, server: "everyplace", tool: "search" }]), now)
  assert.deepEqual((await read()).rows, [])
  await assert.rejects(share("first", second, true), { status: 404 })
  await share("first", first, true)
  await reportLimitation(db, "first", first, { ...report, tool_name: tool }, now)
  assert.equal((await read()).rows[0].reports, 1)
  await share("second", second, true)
  assert.deepEqual(await read(), {
    from: "2026-12-04", to: day, praise: [], nextPage: null,
    rows: [{ server: "everyplace", tool: "search", tool_name: tool, feedback_type: "issue", reports: 2, completed: 0,
      blocked: 2, unknown: 0, daily: [{ day, reports: 2, completed: 0, blocked: 2 }] }],
  })
  assert.equal((await productLimitations(db, { days: 30 }, now)).rows[0].reports, 4)
  await share("first", first, false)
  assert.equal((await read()).rows[0].reports, 1)
  await clearLimitations(db, "second", second)
  assert.deepEqual((await read()).rows, [])
  assert.equal((await workspaceLimitations(db, "first", { id: first, server: "everyplace" }, now)).rows[0].reports, 4)
})
