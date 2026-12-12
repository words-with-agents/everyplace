import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import {
  claimPairing,
  createPairing,
  createWorkspace,
  deleteItem,
  deviceSync,
  getWorkspace,
  listWorkspaces,
  machineFromToken,
  removeMachine,
  saveItem,
  setPrimary,
} from "../server/utils/loadout.ts"
import { ItemBody, SyncBody } from "../server/utils/loadout-schemas.ts"
import { testDb } from "./helpers.ts"

const skill = { kind: "skill" as const, name: "pdf-tools", body: "---\nname: pdf-tools\n---\nUse it." }
const rejects = (promise: Promise<unknown>, status: number) => assert.rejects(promise, (error: any) => error.status === status)

test("each account starts with Personal and Work, once", async () => {
  const db = testDb()
  const first = await listWorkspaces(db, "u1")
  assert.deepEqual(first.map((w) => w.name), ["Personal", "Work"])
  assert.deepEqual(await listWorkspaces(db, "u1"), first)
  await createWorkspace(db, "u1", "Side")
  assert.equal((await listWorkspaces(db, "u1")).length, 3)
  await rejects(createWorkspace(db, "u1", "Side"), 409)
  assert.deepEqual((await listWorkspaces(db, "u2")).map((w) => w.name), ["Personal", "Work"])
})

test("another user's workspace is a 404 for every operation", async () => {
  const db = testDb()
  const [mine] = await listWorkspaces(db, "u1")
  const item = await saveItem(db, "u1", mine!.id, skill)
  await rejects(getWorkspace(db, "u2", mine!.id), 404)
  await rejects(saveItem(db, "u2", mine!.id, skill), 404)
  await rejects(deleteItem(db, "u2", mine!.id, item.id), 404)
  await rejects(createPairing(db, "u2", mine!.id), 404)
  const [theirs] = await listWorkspaces(db, "u2")
  await rejects(deleteItem(db, "u2", theirs!.id, item.id), 404)
})

test("edits need the current version, and each change moves the revision", async () => {
  const db = testDb()
  const [ws] = await listWorkspaces(db, "u1")
  const created = await saveItem(db, "u1", ws!.id, skill)
  assert.equal(created.version, 1)
  const updated = await saveItem(db, "u1", ws!.id, { ...skill, id: created.id, version: 1, body: "v2" })
  assert.equal(updated.version, 2)
  await assert.rejects(saveItem(db, "u1", ws!.id, { ...skill, id: created.id, version: 1, body: "stale" }), (error: any) => {
    assert.equal(error.status, 409)
    assert.equal(error.data.current.body, "v2")
    return true
  })
  await rejects(saveItem(db, "u1", ws!.id, { ...skill, id: created.id, body: "no version" }), 400)
  await rejects(saveItem(db, "u1", ws!.id, skill), 409)
  await deleteItem(db, "u1", ws!.id, created.id)
  const after = await getWorkspace(db, "u1", ws!.id)
  assert.equal(after.revision, 3)
  assert.deepEqual(after.items, [])
})

test("a pairing code works once, before it expires, and removal revokes the token", async () => {
  const db = testDb()
  const [ws] = await listWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, skill)
  const { code, expiresAt } = await createPairing(db, "u1", ws!.id)
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.ok(expiresAt > Date.now())
  const paired = await claimPairing(db, code.toLowerCase().replace("-", " "), "laptop")
  assert.equal(paired.workspaceName, "Personal")
  await rejects(claimPairing(db, code, "again"), 400)
  await rejects(claimPairing(db, "ZZZZ-ZZZZ", "nope"), 400)

  const machine = await machineFromToken(db, `Bearer ${paired.token}`)
  const full = await deviceSync(db, machine, { applied: -1, since: -1, diskFree: 10, memoryFree: 20, jobs: ["drop"] })
  assert.equal(full.items!.length, 1)
  assert.deepEqual(await deviceSync(db, machine, { applied: full.revision, since: full.revision }), { revision: full.revision, items: null })
  const view = await getWorkspace(db, "u1", ws!.id)
  assert.equal(view.machines[0]!.revision, full.revision)
  assert.equal(view.machines[0]!.name, "laptop")

  await removeMachine(db, "u1", ws!.id, paired.machineId)
  await rejects(machineFromToken(db, `Bearer ${paired.token}`), 401)
  await rejects(machineFromToken(db, "Bearer nope"), 401)
})

test("expired codes are refused", async () => {
  const db = testDb()
  const [ws] = await listWorkspaces(db, "u1")
  const realNow = Date.now
  const { code } = await createPairing(db, "u1", ws!.id)
  Date.now = () => realNow() + 11 * 60 * 1000
  try {
    await rejects(claimPairing(db, code, "late"), 400)
  } finally {
    Date.now = realNow
  }
})

test("item validation", () => {
  const ok = (input: unknown) => v.safeParse(ItemBody, input).success
  assert.ok(ok(skill))
  assert.ok(!ok({ ...skill, name: "PDF Tools" }))
  assert.ok(!ok({ ...skill, name: "../x" }))
  assert.ok(ok({ kind: "script", name: "deploy.sh", body: "echo hi" }))
  assert.ok(!ok({ kind: "script", name: "../deploy.sh", body: "echo hi" }))
  assert.ok(!ok({ kind: "instruction", name: ".bashrc", body: "x" }))
  assert.ok(ok({ kind: "connection", name: "Linear", body: "https://mcp.linear.app/sse", source: "" }))
  assert.ok(!ok({ kind: "connection", name: "Linear", body: "javascript:alert(1)" }))
  assert.ok(!ok({ ...skill, body: "x".repeat(300 * 1024) }))
  assert.ok(!v.safeParse(SyncBody, { applied: -2, since: 0 }).success)
})

test("the owner selects one paired primary and a stale choice cannot replace it", async () => {
  const db = testDb()
  const [personal, work] = await listWorkspaces(db, "u1")
  const id = personal!.id
  const pair = async (workspace: string) => (await claimPairing(db, (await createPairing(db, "u1", workspace)).code, "Laptop")).machineId
  const first = await pair(id)
  const second = await pair(id)
  const other = await pair(work!.id)
  const view = () => getWorkspace(db, "u1", id)
  assert.equal((await view()).primaryMachineId, null)
  await rejects(setPrimary(db, "u2", id, first, null), 404)
  await rejects(setPrimary(db, "u1", id, other, null), 409)
  assert.deepEqual(await setPrimary(db, "u1", id, first, null), { primaryMachineId: first })
  await rejects(setPrimary(db, "u1", id, second, null), 409)
  assert.equal((await view()).primaryMachineId, first)
  await setPrimary(db, "u1", id, second, first)
  await rejects(setPrimary(db, "u1", id, null, first), 409)
  await removeMachine(db, "u1", id, first)
  assert.equal((await view()).primaryMachineId, second)
  await setPrimary(db, "u1", id, null, second)
  assert.equal((await view()).primaryMachineId, null)
  await setPrimary(db, "u1", id, second, null)
  await removeMachine(db, "u1", id, second)
  assert.equal((await view()).primaryMachineId, null)
  assert.equal((await view()).revision, 0)
})
