import assert from "node:assert/strict"
// @ts-expect-error plain JavaScript script
import { copyDatabase, migrations } from "../scripts/copy-database.mjs"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { defaultKeyHasher } from "@better-auth/api-key"
import { drizzle } from "drizzle-orm/node-sqlite"
import { eq } from "drizzle-orm"
import { apikey } from "../server/databases/default/auth.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { createWorkspace, deviceSync, deviceSyncFromToken, machineFromToken, removeMachine, type Db } from "../server/utils/everyplace.ts"
import { sha256 } from "../server/utils/tokens.ts"
import { testDb, testKeys, pairComputer } from "./helpers.ts"

async function keyOf(db: Db, machineId: string) {
  const [key] = await db.select().from(apikey).innerJoin(everyplaceMachines, eq(everyplaceMachines.keyId, apikey.id)).where(eq(everyplaceMachines.id, machineId))
  return key!.apikey
}

async function paired(skillsOnly = false) {
  const db = testDb()
  const keys = testKeys(db)
  const { id } = await createWorkspace(db, "owner", "Personal")
  const claim = await pairComputer(db, "owner", id, "Laptop", skillsOnly)
  return { db, keys, id, ...claim, auth: "Bearer " + claim.token }
}

test("pairing mints a user-owned api key that resolves the computer", async () => {
  const { db, token, machineId, workspaceId, auth } = await paired()
  assert.match(token, /^lo_[A-Za-z0-9]+$/)
  const [machine] = await db.select({ key: everyplaceMachines.keyId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, machineId))
  const [key] = await db.select().from(apikey).where(eq(apikey.id, machine!.key))
  assert.equal(key!.key, await defaultKeyHasher(token))
  assert.equal(key!.referenceId, "owner")
  assert.deepEqual(JSON.parse(key!.metadata as string), { machineId, workspaceId })
  assert.equal((await machineFromToken(db, auth)).id, machineId)
})

test("a different valid key cannot impersonate a computer through matching metadata", async () => {
  const { db, keys, machineId, workspaceId } = await paired()
  const other = await keys.createApiKey({ body: { userId: "owner", prefix: "lo_", metadata: { machineId, workspaceId } } })
  await assert.rejects(machineFromToken(db, "Bearer " + other.key), { status: 401 })
})

test("a computer's key is refused wherever verifyApiKey refuses it", async () => {
  const cases: Record<string, (db: Db, machineId: string) => unknown> = {
    disabled: db => db.update(apikey).set({ enabled: false }),
    expired: db => db.update(apikey).set({ expiresAt: new Date(Date.now() - 1000) }),
    "used up": db => db.update(apikey).set({ remaining: 0 }),
    "of another config": db => db.update(apikey).set({ configId: "skill" }),
    deleted: db => db.delete(apikey),
  }
  for (const [name, revoke] of Object.entries(cases)) {
    const { db, keys, auth, token, machineId } = await paired()
    assert.equal((await machineFromToken(db, auth)).id, machineId)
    await revoke(db, machineId)
    await assert.rejects(machineFromToken(db, auth), { status: 401 }, name)
    await assert.rejects(deviceSyncFromToken(db, auth, { applied: 0, since: 0 }), { status: 401 }, name)
    assert.equal((await keys.verifyApiKey({ body: { key: token, configId: "default" } })).valid, false, name)
  }
  const { db, auth, id, machineId } = await paired()
  await removeMachine(db, "owner", id, machineId)
  assert.equal((await db.select().from(apikey)).length, 0)
  await assert.rejects(machineFromToken(db, auth), { status: 401 })
})

test("a key that names another computer, counts its uses or is not a computer token gets 401", async () => {
  const { db, auth, token, machineId } = await paired()
  const other = await pairComputer(db, "owner", (await createWorkspace(db, "owner", "Work")).id, "Desktop")
  assert.equal((await machineFromToken(db, "Bearer " + other.token)).id, other.machineId)
  for (const header of [null, "", token, "Basic " + token, "Bearer ", "Bearer ep_" + token.slice(3), auth + " x", "Bearer lo_unknown", auth.slice(0, -1)])
    await assert.rejects(machineFromToken(db, header), { status: 401 }, String(header))

  await db.update(apikey).set({ metadata: JSON.stringify({ machineId: other.machineId }) }).where(eq(apikey.id, (await keyOf(db, machineId)).id))
  await assert.rejects(machineFromToken(db, auth), { status: 401 })
  await db.update(apikey).set({ metadata: JSON.stringify({ machineId }), remaining: 5 })
  await assert.rejects(machineFromToken(db, auth), { status: 401 })
  await db.update(apikey).set({ remaining: null, expiresAt: new Date(Date.now() + 60_000) })
  assert.equal((await machineFromToken(db, auth)).id, machineId)
})

test("a computer's request checks its key inside its own query and writes nothing to the key", async () => {
  const queries: string[] = []
  const db = testDb({ logQuery(query) { queries.push(query) } })
  const { id } = await createWorkspace(db, "owner", "Personal")
  const { token, machineId } = await pairComputer(db, "owner", id, "Laptop")
  const before = await keyOf(db, machineId)
  queries.length = 0
  assert.deepEqual(await deviceSyncFromToken(db, "Bearer " + token, { applied: 0, since: 0 }), { revision: 0, items: null })
  assert.equal(queries.length, 2)
  assert.match(queries[0]!, /^select .*"apikey"/)
  assert.deepEqual(await keyOf(db, machineId), before)
  assert.equal(before.lastRequest, null)
})

test("a skills-only computer stays limited with its api key", async () => {
  const { db, auth } = await paired(true)
  const machine = await machineFromToken(db, auth)
  assert.equal(machine.skillsOnly, true)
  assert.equal((await deviceSync(db, machine, { applied: 0, since: -1 })).skillsOnly, true)
})

test("the migration moves hex token hashes into the api-key plugin", async () => {
  const sqlite = new DatabaseSync(":memory:")
  const source = new DatabaseSync(":memory:")
  for (const sql of migrations()) {
    source.exec(sql)
    sqlite.exec(sql)
  }
  source.exec("DROP TABLE apikey")
  const legacy: Db = drizzle({ client: source })
  const { id } = await createWorkspace(legacy, "owner", "Personal")
  const tokens = ["lo_" + "Zz9-_".repeat(8) + "abc", "lo_" + "Q".repeat(43)]
  for (const [i, token] of tokens.entries())
    source.prepare("INSERT INTO machines (id, workspace_id, name, token_hash, last_seen, created_at) VALUES (?, ?, ?, ?, 0, 1)").run(`mc_${i}`, id, "Old", await sha256(token))
  sqlite.exec(copyDatabase(source).sql)
  const db: Db = drizzle({ client: sqlite })

  for (const [i, token] of tokens.entries()) {
    const [key] = await db.select().from(apikey).where(eq(apikey.id, `mc_${i}`))
    assert.equal(key!.key, await defaultKeyHasher(token))
    assert.equal(key!.referenceId, "owner")
    assert.equal((await machineFromToken(db, "Bearer " + token)).id, `mc_${i}`)
  }
  assert.deepEqual((await db.select({ key: everyplaceMachines.keyId }).from(everyplaceMachines)).map(row => row.key), ["mc_0", "mc_1"])
  await db.update(apikey).set({ enabled: false })
  await assert.rejects(machineFromToken(db, "Bearer " + tokens[0]), { status: 401 })
})
