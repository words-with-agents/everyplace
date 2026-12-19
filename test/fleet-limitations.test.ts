import assert from "node:assert/strict"
import { test } from "node:test"
import { parse, safeParse } from "valibot"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { FleetSearch } from "../server/utils/everyplace-schemas.ts"
import { claimPairing, createPairing, removeMachine, restrictToSkills } from "../server/utils/everyplace.ts"
import { deviceLimitations, fleetLimitations, reportLimitation, saveLimitations } from "../server/utils/limitations.ts"
import { setAgentUsageAccess } from "../server/utils/usage.ts"
import { privateWorkspaces, testDb, testKeys } from "./helpers.ts"

const now = Date.parse("2026-12-10T12:00Z")
const day = "2026-12-10"
const row = { server: "drop", tool: "publish", feedback_type: "issue" as const, reports: 2, completed: 1, blocked: 0 }

test("fleet GET filters reject destination overrides, examples and coercion", () => {
  const values = { machineId: "mc_123", server: "drop", tool: "publish", impact: "blocked" }
  assert.deepEqual(parse(FleetSearch, { ...values, days: "7", page: "2", minReports: "1" }), { ...values, days: 7, page: 2, minReports: 1 })
  for (const invalid of [{ id: "ws_other" }, { workspaceId: "ws_other" }, { includeDetails: "true" }, { tool: "drop.publish" },
    { days: "2" }, { page: "0" }, { page: ["1"] }, { minReports: "1e2" }, { minReports: "0" }, { minReports: "9007199254740992" }])
    assert.equal(safeParse(FleetSearch, invalid).success, false)
})

test("fleet reads expose only the selected workspace's full pairings and shared counts", async () => {
  const db = testDb()
  const [personal, work] = await privateWorkspaces(db, "owner")
  const id = personal!.id
  const pair = async (name: string, workspace = id) => claimPairing(db, testKeys(db), (await createPairing(db, "owner", workspace)).code, name)
  const laptop = await pair("Laptop")
  const desktop = await pair("Desktop")
  const empty = await pair("Empty")
  const silent = await pair("Silent")
  const other = await pair("Other", work!.id)
  const read = (filters: Parameters<typeof deviceLimitations>[2] = {}) => deviceLimitations(db, testKeys(db), "Bearer " + laptop.token, filters, now)
  const upload = (machine: typeof laptop, rows: typeof row[]) => saveLimitations(db, machine.machineId, { day, updatedAt: now, limitations: { version: 1, rows } }, now)
  await upload(laptop, [row])
  await upload(desktop, [{ ...row, reports: 1, completed: 0, blocked: 1 }])
  await upload(empty, [])
  await upload(other, [{ ...row, reports: 100 }])
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, true)
  await reportLimitation(db, "owner", id, { feedback_type: "issue", tool_name: "drop.publish", summary: "Private example" }, now)
  const all = await read()
  assert.deepEqual(await fleetLimitations(db, "owner", id, {}, "console", now), all)
  assert.deepEqual(await fleetLimitations(db, "owner", id, {}, "oauth", now), all)
  await assert.rejects(fleetLimitations(db, "stranger", id, {}, "console", now), { status: 404 })
  assert.doesNotMatch(JSON.stringify(all), /Other|Private example|observed|examples/)
  assert.equal(all.rows[0].reports, 3)
  assert.deepEqual(all.coverage, { from: "2026-12-04", to: day, cutoff: now, reportingMachines: 3, expectedMachines: 4, completeDays: 0 })
  assert.deepEqual(Object.fromEntries(all.machines.map(m => [m.name, m.reporting])), { Laptop: true, Desktop: true, Empty: true, Silent: false })
  assert.equal((await read({ impact: "unknown", minReports: 3 })).rows[0].reports, 3)
  assert.deepEqual((await read({ minReports: 4 })).rows, [])
  const selected = await read({ machineId: laptop.machineId, days: 1 })
  assert.equal(selected.machines.length, 4)
  assert.equal(selected.coverage.completeDays, 1)
  assert.equal(selected.coverage.expectedMachines, 1)
  assert.equal(selected.rows[0].reports, 2)
  assert.deepEqual((await read({ machineId: laptop.machineId, impact: "blocked" })).rows, [])
  assert.equal((await read({ machineId: silent.machineId })).coverage.reportingMachines, 0)
  await assert.rejects(read({ machineId: other.machineId }), { status: 400 })
  await restrictToSkills(db, desktop.machineId)
  assert.equal((await read()).rows[0].reports, 2)
  await assert.rejects(read({ machineId: desktop.machineId }), { status: 400 })
  await restrictToSkills(db, laptop.machineId)
  await assert.rejects(read(), { status: 403 })
  await removeMachine(db, "owner", id, laptop.machineId)
  await assert.rejects(read(), { status: 401 })
})
