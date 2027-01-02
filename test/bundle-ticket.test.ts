import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import test from "node:test"
import { eq } from "drizzle-orm"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { createWorkspace, machineFromToken } from "../server/utils/everyplace.ts"
import { TEST_SECRET, testDb, pairComputer, byId } from "./helpers.ts"
import { issueBundleTicketFromToken, verifyBundlePeerFromToken } from "../server/utils/device-inline.ts"

const revision = "a".repeat(64)

async function computers() {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const pair = async () => machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", id, "Laptop")).token)
  return { db, source: await pair(), target: await pair() }
}

test("a ticket from the server proves the receiving computer to the source", async () => {
  const { db, source, target } = await computers()
  const ticket = await issueBundleTicketFromToken(db, byId(target), { source: source.id, revision }, TEST_SECRET)
  assert.deepEqual(await verifyBundlePeerFromToken(db, byId(source), ticket, TEST_SECRET), { machineId: target.id, source: source.id })
  await assert.rejects(verifyBundlePeerFromToken(db, byId(source), ticket, "another-secret"), { status: 403 })
  await assert.rejects(verifyBundlePeerFromToken(db, byId(source), { ...ticket, revision: "b".repeat(64) }, TEST_SECRET), { status: 403 })
})

test("a proof keyed by the stored key id is rejected", async () => {
  const { db, source, target } = await computers()
  const [row] = await db.select({ key: everyplaceMachines.keyId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, target.id))
  const expires = Date.now() + 60_000
  for (const label of ["bundle", "bundle-ticket"]) {
    const proof = createHmac("sha256", row!.key).update([label, source.id, target.id, revision, expires].join(":")).digest("hex")
    await assert.rejects(verifyBundlePeerFromToken(db, byId(source), { machineId: target.id, revision, expires, proof }, TEST_SECRET), { status: 403 })
  }
})

test("an expired ticket is rejected", async t => {
  const { db, source, target } = await computers()
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const ticket = await issueBundleTicketFromToken(db, byId(target), { source: source.id, revision }, TEST_SECRET)
  t.mock.timers.tick(120_000)
  await assert.rejects(verifyBundlePeerFromToken(db, byId(source), ticket, TEST_SECRET), { status: 403 })
})

test("tickets are only issued for another computer in the same workspace", async () => {
  const { db, target } = await computers()
  await assert.rejects(issueBundleTicketFromToken(db, byId(target), { source: target.id, revision }, TEST_SECRET), { status: 404 })
  await assert.rejects(issueBundleTicketFromToken(db, byId(target), { source: "mc_" + "c".repeat(32), revision }, TEST_SECRET), { status: 404 })
})
