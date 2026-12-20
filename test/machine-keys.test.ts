import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import test from "node:test"
import { defaultKeyHasher } from "@better-auth/api-key"
import { drizzle } from "drizzle-orm/node-sqlite"
import { eq } from "drizzle-orm"
import { apikey } from "../server/databases/default/auth.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { createWorkspace, deviceSync, machineFromToken, removeMachine, type Db } from "../server/utils/everyplace.ts"
import { sha256 } from "../server/utils/tokens.ts"
import { testDb, testKeys, pairComputer } from "./helpers.ts"

async function paired(skillsOnly = false) {
  const db = testDb()
  const keys = testKeys(db)
  const { id } = await createWorkspace(db, "owner", "Personal")
  const claim = await pairComputer(db, "owner", id, "Laptop", skillsOnly)
  return { db, keys, id, ...claim, auth: "Bearer " + claim.token }
}

test("pairing mints a user-owned api key that resolves the computer", async () => {
  const { db, keys, token, machineId, workspaceId, auth } = await paired()
  assert.match(token, /^lo_[A-Za-z0-9]+$/)
  const [machine] = await db.select({ key: everyplaceMachines.tokenHash }).from(everyplaceMachines).where(eq(everyplaceMachines.id, machineId))
  const [key] = await db.select().from(apikey).where(eq(apikey.id, machine!.key))
  assert.equal(key!.key, await defaultKeyHasher(token))
  assert.equal(key!.referenceId, "owner")
  assert.deepEqual(JSON.parse(key!.metadata as string), { machineId, workspaceId })
  assert.equal((await machineFromToken(db, keys, auth)).id, machineId)
})

test("a different valid key cannot impersonate a computer through matching metadata", async () => {
  const { db, keys, machineId, workspaceId } = await paired()
  const other = await keys.createApiKey({ body: { userId: "owner", prefix: "lo_", metadata: { machineId, workspaceId } } })
  await assert.rejects(machineFromToken(db, keys, "Bearer " + other.key), { status: 401 })
})

test("a disabled, expired or removed key gets 401", async () => {
  for (const revoke of [
    (db: Db) => db.update(apikey).set({ enabled: false }),
    (db: Db) => db.update(apikey).set({ expiresAt: new Date(Date.now() - 1000) }),
  ]) {
    const { db, keys, auth } = await paired()
    await revoke(db)
    await assert.rejects(machineFromToken(db, keys, auth), { status: 401 })
  }
  const { db, keys, auth, id, machineId } = await paired()
  await removeMachine(db, "owner", id, machineId)
  assert.equal((await db.select().from(apikey)).length, 0)
  await assert.rejects(machineFromToken(db, keys, auth), { status: 401 })
})

test("a skills-only computer stays limited with its api key", async () => {
  const { db, keys, auth } = await paired(true)
  const machine = await machineFromToken(db, keys, auth)
  assert.equal(machine.skillsOnly, true)
  assert.equal((await deviceSync(db, machine, { applied: 0, since: -1 })).skillsOnly, true)
})

test("a token stored as a hex hash still resolves until it is migrated", async () => {
  const { db, keys, id } = await paired()
  const token = "lo_" + "a".repeat(43)
  await db.insert(everyplaceMachines).values({ id: "mc_legacy", workspaceId: id, name: "Old", tokenHash: await sha256(token), lastSeen: 0, createdAt: 0 })
  assert.equal((await machineFromToken(db, keys, "Bearer " + token)).id, "mc_legacy")
})

test("the migration moves hex token hashes into the api-key plugin", async () => {
  const sqlite = new DatabaseSync(":memory:")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  const migration = dirs.findIndex(dir => dir.endsWith("_machine_api_keys"))
  const apply = (dir: string) => sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))
  dirs.slice(0, migration).forEach(apply)
  const db: Db = drizzle({ client: sqlite })
  const { id } = await createWorkspace(db, "owner", "Personal")
  const tokens = ["lo_" + "Zz9-_".repeat(8) + "abc", "lo_" + "Q".repeat(43)]
  for (const [i, token] of tokens.entries())
    await db.insert(everyplaceMachines).values({ id: `mc_${i}`, workspaceId: id, name: "Old", tokenHash: await sha256(token), lastSeen: 0, createdAt: 1 })
  dirs.slice(migration).forEach(apply)

  for (const [i, token] of tokens.entries()) {
    const [key] = await db.select().from(apikey).where(eq(apikey.id, `mc_${i}`))
    assert.equal(key!.key, await defaultKeyHasher(token))
    assert.equal(key!.referenceId, "owner")
    assert.equal((await machineFromToken(db, testKeys(db), "Bearer " + token)).id, `mc_${i}`)
  }
  assert.deepEqual((await db.select({ key: everyplaceMachines.tokenHash }).from(everyplaceMachines)).map(row => row.key), ["mc_0", "mc_1"])
  await db.update(apikey).set({ enabled: false })
  await assert.rejects(machineFromToken(db, testKeys(db), "Bearer " + tokens[0]), { status: 401 })
})
