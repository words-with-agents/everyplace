import assert from "node:assert/strict"
import { test } from "node:test"
import { sql } from "drizzle-orm"
import { safeParse } from "valibot"
import { saveActionsFromToken, workspaceActions } from "../server/utils/actions.ts"
import { createWorkspace, removeMachine, updateMachine } from "../server/utils/everyplace.ts"
import { ActionsBody, ActionLogSearch } from "../server/utils/everyplace-schemas.ts"
import { testDb, pairComputer, byId } from "./helpers.ts"

const now = Date.parse("2026-12-16T12:00:00Z")
const hex = (n: number) => String(n).padStart(64, "0")
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const action = (n: number, extra = {}) => ({
  id: uuid(n), at: now - n * 1000, kind: "revive", actor: "recovery", subjectKind: "thread", subject: hex(n), outcome: "ok", ...extra,
}) as const

async function paired() {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const { id: other } = await createWorkspace(db, "owner", "Work")
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  return { db, id, other, machineId }
}

test("uploads carry no titles, paths or error text and no more than 100 actions", () => {
  const valid = { epoch: 0, actions: [action(1, { cause: "quota", project: "app", parentId: uuid(2) })] }
  assert.ok(safeParse(ActionsBody, valid).success)
  for (const bad of [{ detail: { title: "Fix login" } }, { subject: "thread-1" }, { project: "/home/maxi/app" },
    { kind: "reboot" }, { cause: "rain" }, { id: "not-a-uuid" }])
    assert.equal(safeParse(ActionsBody, { epoch: 0, actions: [action(1, bad)] }).success, false)
  assert.equal(safeParse(ActionsBody, { epoch: 0, actions: Array.from({ length: 101 }, (_, i) => action(i)) }).success, false)
})

test("actions are saved once per id, change outcome on repeat, and read back newest first", async () => {
  const { db, id, other, machineId } = await paired()
  assert.deepEqual(await saveActionsFromToken(db, byId(machineId), { epoch: true }, now), { epoch: 0 })
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1, { outcome: "pending" }), action(2), action(3)] }, now)
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1, { outcome: "ok", at: now - 99 })] }, now)
  const { actions, nextCursor } = await workspaceActions(db, "owner", id, {}, now)
  assert.equal(nextCursor, null)
  assert.deepEqual(actions.map(row => [row.id, row.outcome, row.at]), [[uuid(1), "ok", now - 1000], [uuid(2), "ok", now - 2000], [uuid(3), "ok", now - 3000]])
  assert.equal(actions[0]!.machineId, machineId)
  assert.deepEqual((await workspaceActions(db, "owner", other, {}, now)).actions, [])
  await assert.rejects(workspaceActions(db, "stranger", id, {}, now), { status: 404 })
})

test("a skills-only computer that shares actions has them saved", async () => {
  const { db, id, machineId } = await paired()
  await updateMachine(db, "owner", id, machineId, { skillsOnly: true })
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1)] }, now)
  assert.deepEqual((await workspaceActions(db, "owner", id, {}, now)).actions.map(row => row.id), [uuid(1)])
})

test("pages with a cursor, filters by kind and time, and hides actions older than 30 days", async () => {
  const { db, id, machineId } = await paired()
  await saveActionsFromToken(db, byId(machineId), { epoch: true }, now)
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [1, 2, 3, 4, 5].map(n => action(n, { at: now - 1000 })) }, now)
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(6, { kind: "park", at: now - 500 })] }, now)
  const first = await workspaceActions(db, "owner", id, { limit: 3 }, now)
  assert.equal(first.actions.length, 3)
  const second = await workspaceActions(db, "owner", id, { limit: 3, before: first.nextCursor! }, now)
  assert.deepEqual([...first.actions, ...second.actions].map(row => row.id), [uuid(6), uuid(5), uuid(4), uuid(3), uuid(2), uuid(1)])
  assert.equal(second.nextCursor, null)
  assert.deepEqual((await workspaceActions(db, "owner", id, { kind: "park" }, now)).actions.map(row => row.id), [uuid(6)])
  assert.equal((await workspaceActions(db, "owner", id, { after: now - 1500 }, now)).actions.length, 6)
  assert.deepEqual((await workspaceActions(db, "owner", id, {}, now + 31 * 86_400_000)).actions, [])
  assert.deepEqual(safeParse(ActionLogSearch, { limit: "3", after: "5", kind: "park" }).output, { limit: 3, after: 5, kind: "park" })
  assert.equal(safeParse(ActionLogSearch, { limit: "0" }).success, false)
})

test("a stale epoch, old actions and unknown computers are refused", async () => {
  const { db, id, machineId } = await paired()
  await saveActionsFromToken(db, byId(machineId), { epoch: true }, now)
  await assert.rejects(saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1, { at: now - 31 * 86_400_000 })] }, now), { status: 422 })
  await assert.rejects(saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1, { at: now + 3_600_000 })] }, now), { status: 422 })
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1)] }, now)
  await saveActionsFromToken(db, byId(machineId), { clear: true }, now)
  assert.deepEqual((await workspaceActions(db, "owner", id, {}, now)).actions, [])
  await assert.rejects(saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1)] }, now), { status: 409 })
  assert.deepEqual(await saveActionsFromToken(db, byId(machineId), { epoch: true }, now), { epoch: 1 })
  await saveActionsFromToken(db, byId(machineId), { epoch: 1, actions: [action(1)] }, now)
  assert.equal((await workspaceActions(db, "owner", id, {}, now)).actions.length, 1)
  await assert.rejects(saveActionsFromToken(db, byId("mc_missing"), { epoch: true }, now), { status: 401 })
})

test("old rows are pruned on the next upload and removing the computer deletes its actions", async () => {
  const { db, id, machineId } = await paired()
  await saveActionsFromToken(db, byId(machineId), { epoch: true }, now)
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(1, { at: now - 29 * 86_400_000 })] }, now)
  const later = now + 2 * 86_400_000
  await saveActionsFromToken(db, byId(machineId), { epoch: 0, actions: [action(2, { at: later })] }, later)
  const rows = await db.all<{ id: string }>(sql`SELECT id FROM computer_actions`)
  assert.deepEqual(rows.map(row => row.id), [uuid(2)])
  await removeMachine(db, "owner", id, machineId)
  assert.equal((await db.all(sql`SELECT id FROM computer_actions`)).length, 0)
})
