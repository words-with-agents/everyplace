import assert from "node:assert/strict"
import test from "node:test"
import { safeParse } from "valibot"
import { createWorkspace, cuaMachines, deviceSync, getWorkspace, machineFromToken, restrictToSkills, updateMachine } from "../server/utils/everyplace.ts"
import { MachineBody } from "../server/utils/everyplace-schemas.ts"
import { pairComputer, testDb, testKeys } from "./helpers.ts"

test("computer use is opt-in, scoped to full computers in one profile and revocable", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const other = await createWorkspace(db, "owner", "Work")
  const studio = await pairComputer(db, "owner", id, "Studio")
  const client = await pairComputer(db, "owner", id, "Server")
  const outside = await pairComputer(db, "owner", other.id, "Office")
  const device = (token: string) => machineFromToken(db, testKeys(db), "Bearer " + token)
  const poll = async (token: string) => deviceSync(db, await device(token), { applied: 0, since: 0, cua: true })
  const cua = { preference: "preferred", instructions: "Use the remote-browser skill" } as const
  assert.ok(!("cua" in await poll(client.token)))
  assert.equal(safeParse(MachineBody, { cua }).success, true)
  assert.equal(safeParse(MachineBody, { cua: { ...cua, ssh: "owner@studio" } }).success, false)
  await updateMachine(db, "owner", id, studio.machineId, { cua })
  assert.deepEqual((await getWorkspace(db, "owner", id)).machines.find(m => m.id === studio.machineId)?.cua, cua)
  assert.equal((await poll(client.token)).cua, true)
  assert.deepEqual(await cuaMachines(db, await device(client.token)), [{ id: studio.machineId, name: "Studio", online: true, cua }])
  assert.deepEqual(await cuaMachines(db, await device(outside.token)), [])
  await restrictToSkills(db, client.machineId)
  assert.deepEqual(await cuaMachines(db, await device(client.token)), [])
  assert.ok(!("cua" in await poll(client.token)))
  await updateMachine(db, "owner", id, studio.machineId, { cua: null })
  assert.ok(!("cua" in await poll(studio.token)))
})
