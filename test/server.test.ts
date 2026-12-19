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
  initializeWorkspaces,
  listWorkspaces,
  machineFromToken,
  removeMachine,
  requestDoctor,
  saveItem,
  setPrimary,
  teleproxyServer,
  updateWorkspace,
} from "../server/utils/everyplace.ts"
import { ItemBody, SyncBody, WorkspaceSettings } from "../server/utils/everyplace-schemas.ts"
import { privateWorkspaces, testDb, testKeys } from "./helpers.ts"

const skill = { kind: "skill" as const, name: "pdf-tools", body: "---\nname: pdf-tools\n---\nUse it." }
const rejects = (promise: Promise<unknown>, status: number) => assert.rejects(promise, (error: any) => error.status === status)

test("listing workspaces before setup leaves a new account empty", async () => {
  const db = testDb()
  assert.deepEqual(await listWorkspaces(db, "u1"), [])
  await createWorkspace(db, "u1", "Personal")
  assert.deepEqual((await listWorkspaces(db, "u1")).map(w => w.name), ["Personal"])
})

test("each account starts with Personal, once", async () => {
  const db = testDb()
  const first = await initializeWorkspaces(db, "u1")
  assert.deepEqual(first.map((w) => [w.name, w.personal]), [["Personal", true]])
  assert.deepEqual(await initializeWorkspaces(db, "u1"), first)
  await createWorkspace(db, "u1", "Side")
  assert.equal((await initializeWorkspaces(db, "u1")).length, 2)
  await rejects(createWorkspace(db, "u1", "Side"), 409)
  assert.deepEqual((await initializeWorkspaces(db, "u2")).map((w) => w.name), ["Personal"])
})

test("workspace names and logos belong to the owner and stay out of agent listings", async () => {
  const db = testDb()
  const [mine] = await initializeWorkspaces(db, "u1")
  const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const settings = v.parse(WorkspaceSettings, { name: "  Studio  ", logo })
  assert.equal(v.is(WorkspaceSettings, { name: " ", logo }), false)
  assert.equal(v.is(WorkspaceSettings, { name: "Studio", logo: "https://example.com/image.png" }), false)
  assert.equal(v.is(WorkspaceSettings, { name: "Studio", logo: logo.repeat(1000) }), false)
  await rejects(updateWorkspace(db, "u2", mine!.id, settings), 404)
  await createWorkspace(db, "u1", "Work")
  await rejects(updateWorkspace(db, "u1", mine!.id, { name: "Work", logo }), 409)
  await updateWorkspace(db, "u1", mine!.id, settings)
  assert.deepEqual((await initializeWorkspaces(db, "u1"))[0], { id: mine!.id, name: "Studio", logo, personal: true })
  assert.deepEqual((await listWorkspaces(db, "u1"))[0], { id: mine!.id, name: "Studio" })
  const detail = await getWorkspace(db, "u1", mine!.id)
  assert.equal(detail.name, "Studio")
  assert.equal(detail.revision, 0)
  await updateWorkspace(db, "u1", mine!.id, { name: "Studio", logo: null })
  assert.deepEqual((await initializeWorkspaces(db, "u1"))[0], { id: mine!.id, name: "Studio", logo: null, personal: true })
})

test("another user's workspace is a 404 for every operation", async () => {
  const db = testDb()
  const [mine] = await initializeWorkspaces(db, "u1")
  const item = await saveItem(db, "u1", mine!.id, skill)
  await rejects(getWorkspace(db, "u2", mine!.id), 404)
  await rejects(saveItem(db, "u2", mine!.id, skill), 404)
  await rejects(deleteItem(db, "u2", mine!.id, item.id), 404)
  await rejects(createPairing(db, "u2", mine!.id), 404)
  const [theirs] = await initializeWorkspaces(db, "u2")
  await rejects(deleteItem(db, "u2", theirs!.id, item.id), 404)
})

test("edits need the current version, and each change moves the revision", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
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
  const [ws] = await initializeWorkspaces(db, "u1")
  await saveItem(db, "u1", ws!.id, skill)
  const { code, expiresAt } = await createPairing(db, "u1", ws!.id)
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.ok(expiresAt > Date.now())
  const paired = await claimPairing(db, testKeys(db), code.toLowerCase().replace("-", " "), "laptop")
  assert.equal(paired.workspaceName, "Personal")
  await rejects(claimPairing(db, testKeys(db), code, "again"), 400)
  await rejects(claimPairing(db, testKeys(db), "ZZZZ-ZZZZ", "nope"), 400)

  const machine = await machineFromToken(db, testKeys(db), `Bearer ${paired.token}`)
  const full = await deviceSync(db, machine, { applied: -1, since: -1, diskFree: 10, memoryFree: 20, jobs: ["drop"] })
  assert.equal(full.items!.length, 1)
  assert.deepEqual(await deviceSync(db, machine, { applied: full.revision, since: full.revision }), { revision: full.revision, items: null })
  const view = await getWorkspace(db, "u1", ws!.id)
  assert.equal(view.machines[0]!.revision, full.revision)
  assert.equal(view.machines[0]!.name, "laptop")

  await removeMachine(db, "u1", ws!.id, paired.machineId)
  await rejects(machineFromToken(db, testKeys(db), `Bearer ${paired.token}`), 401)
  await rejects(machineFromToken(db, testKeys(db), "Bearer nope"), 401)
})

test("expired codes are refused", async () => {
  const db = testDb()
  const [ws] = await initializeWorkspaces(db, "u1")
  const realNow = Date.now
  const { code } = await createPairing(db, "u1", ws!.id)
  Date.now = () => realNow() + 11 * 60 * 1000
  try {
    await rejects(claimPairing(db, testKeys(db), code, "late"), 400)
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

test("Teleproxy only authorizes the current primary of an enabled account", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => claimPairing(db, testKeys(db), (await createPairing(db, "owner", id)).code, "Server")
  const first = await pair()
  const second = await pair()
  const check = (token: string, users = "other, owner") => teleproxyServer(db, testKeys(db), "Bearer " + token, users)
  await rejects(check(first.token), 403)
  await setPrimary(db, "owner", id, first.machineId, null)
  for (const list of ["", "other", "owner2", "*"]) await rejects(check(first.token, list), 403)
  assert.deepEqual(await check(first.token), { machineId: first.machineId })
  await setPrimary(db, "owner", id, second.machineId, first.machineId)
  await rejects(check(first.token), 403)
  assert.deepEqual(await check(second.token), { machineId: second.machineId })
  await removeMachine(db, "owner", id, second.machineId)
  await rejects(check(second.token), 401)
})

test("the owner selects one paired primary and a stale choice cannot replace it", async () => {
  const db = testDb()
  const [personal, work] = await privateWorkspaces(db, "u1")
  const id = personal!.id
  const pair = async (workspace: string) => (await claimPairing(db, testKeys(db), (await createPairing(db, "u1", workspace)).code, "Laptop")).machineId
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

test("Doctor requests stay in the owner's workspace and accept each device's current result once", async () => {
  const db = testDb()
  const [work, other] = await privateWorkspaces(db, "u1")
  const id = work!.id
  const pair = async (ws: string, name: string) => {
    const { code } = await createPairing(db, "u1", ws)
    const { token } = await claimPairing(db, testKeys(db), code, name)
    return () => machineFromToken(db, testKeys(db), "Bearer " + token)
  }
  const first = await pair(id, "A")
  const second = await pair(id, "B")
  const outside = await pair(other!.id, "Other")
  const poll = { applied: 0, since: 0 }
  await rejects(requestDoctor(db, "u2", id), 404)
  const run = await requestDoctor(db, "u1", id)
  assert.equal(run.computers, 2)
  assert.deepEqual(await deviceSync(db, await outside(), poll), { revision: 0, items: null })
  const before = await first()
  assert.deepEqual(await deviceSync(db, before, poll), { revision: 0, items: null, doctorId: run.id })
  const current = await requestDoctor(db, "u1", id)
  await deviceSync(db, before, { ...poll, doctor: { id: run.id, changed: 5 } })
  assert.equal((await first()).doctor?.id, current.id)
  assert.equal((await first()).doctor?.result, undefined)
  const pending = await first()
  const doctor = { id: current.id, changed: 1 }
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor: { ...doctor, path: "/private" } }).success)
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor: { ...doctor, changed: -1 } }).success)
  const doctorDisk = { atLeast: 0, atMost: 4096, entries: 1, complete: true, mirrors: 1 }
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, path: "/private" } }).success)
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, atLeast: -1 } }).success)
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, atMost: -1 } }).success)
  for (const atMost of [null, 0, undefined]) {
    assert.equal(v.parse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, atMost } }).doctorDisk?.atMost, atMost)
  }
  const category = { source: "pnpm-store", atLeast: 2048, atMost: null, entries: 1 }
  const withCategories = { ...doctorDisk, total: 1 << 30, categories: [category, { source: "docker", atLeast: 0, atMost: 512, entries: 2 }] }
  for (const source of ["/home/private", "../private", "private store", "Private", ""]) {
    assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, categories: [{ ...category, source }] } }).success, source)
  }
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, categories: [{ ...category, path: "/private" }] } }).success)
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, categories: Array(41).fill(category) } }).success)
  assert.ok(!v.safeParse(SyncBody, { ...poll, doctor, doctorDisk: { ...doctorDisk, total: -1 } }).success)
  await deviceSync(db, pending, v.parse(SyncBody, { ...poll, doctor, doctorDisk: withCategories }))
  assert.deepEqual((await first()).doctor?.result?.disk, withCategories)
  await deviceSync(db, pending, { ...poll, doctor: { ...doctor, changed: 0 } })
  assert.equal((await first()).doctor?.result?.changed, 1)
  assert.equal((await second()).doctor?.result, undefined)
  await rejects(requestDoctor(db, "u1", id, (await outside()).id), 404)
  const single = await requestDoctor(db, "u1", id, (await second()).id)
  assert.equal(single.computers, 1)
  assert.equal((await second()).doctor?.id, single.id)
  assert.deepEqual(await deviceSync(db, await first(), poll), { revision: 0, items: null })
})
