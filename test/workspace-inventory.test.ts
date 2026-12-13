import assert from "node:assert/strict"
import { test } from "node:test"
import * as v from "valibot"
import { initializeWorkspaces, getWorkspace, saveItem } from "../server/utils/everyplace.ts"
import { saveInventory, readInventory } from "../server/utils/connection-inventory.ts"
import { InventoryBody } from "../shared/connection-inventory.ts"
import { testDb } from "./helpers.ts"

const app = { slug: "notes", accounts: ["saved", "reconnect"] }
const input = { profile: "Work", version: 0, apps: [app] }

test("the web inventory persists separately from agent and device data", async () => {
  const db = testDb()
  const [personal, work] = await initializeWorkspaces(db, "owner")
  const id = work!.id
  const report = v.parse(InventoryBody, input)
  await assert.rejects(saveInventory(db, "other", id, report), { status: 404 })
  await assert.rejects(saveInventory(db, "owner", personal!.id, report), { status: 409 })
  const before = await getWorkspace(db, "owner", id)
  await saveInventory(db, "owner", id, report)
  assert.deepEqual(await getWorkspace(db, "owner", id), before)
  assert.deepEqual(await readInventory(db, "owner", id), { version: 1, apps: [app] })
  assert.deepEqual(await readInventory(db, "owner", personal!.id), { version: 0, apps: [] })
  await assert.rejects(readInventory(db, "other", id), { status: 404 })
  await assert.rejects(saveInventory(db, "owner", id, report), { status: 409 })
  await saveInventory(db, "owner", id, { ...report, version: 1, apps: [] })
  assert.deepEqual(await readInventory(db, "owner", id), { version: 2, apps: [] })
})

test("a reported read belongs to one connection version and cannot carry credentials", async () => {
  const db = testDb()
  const [, work] = await initializeWorkspaces(db, "owner")
  const id = work!.id
  const item = await saveItem(db, "owner", id, { kind: "connection", name: "Notes", body: "https://example.test/mcp" })
  const connection = { itemId: item.id, readVersion: item.version }
  const body = v.parse(InventoryBody, { ...input, apps: [{ ...app, connection }] })
  await saveInventory(db, "owner", id, body)
  assert.deepEqual((await readInventory(db, "owner", id)).apps[0]?.connection, connection)
  await saveItem(db, "owner", id, { ...item, body: "https://another.test/mcp" })
  await assert.rejects(saveInventory(db, "owner", id, { ...body, version: 1 }), { status: 409 })
  for (const apps of [[app, app], [{ ...app, url: "https://example.test" }], [{ ...app, accounts: ["unknown"] }],
    [{ ...app, connection: { ...connection, key: "private" } }], [{ ...app, accounts: Array(101).fill("saved") }]]) {
    assert.equal(v.safeParse(InventoryBody, { ...input, apps }).success, false)
  }
})

test("inventory associations reject scopes and connections from another workspace", async () => {
  const db = testDb()
  const [personal, work] = await initializeWorkspaces(db, "owner")
  const item = { kind: "connection" as const, name: "Notes", body: "https://example.test/mcp" }
  const other = await saveItem(db, "owner", personal!.id, item)
  const scope = await saveItem(db, "owner", work!.id, { ...item, body: item.body + "?connection=scope" })
  for (const { id } of [other, scope]) {
    const report = v.parse(InventoryBody, { ...input, apps: [{ ...app, connection: { itemId: id } }] })
    await assert.rejects(saveInventory(db, "owner", work!.id, report), { status: 409 })
  }
})
