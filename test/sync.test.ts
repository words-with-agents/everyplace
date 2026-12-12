import assert from "node:assert/strict"
import { test } from "node:test"
import { claimPairing, createPairing, deviceSync, listWorkspaces, machineFromToken, requestSync, saveItem } from "../server/utils/everyplace.ts"
import { testDb } from "./helpers.ts"

test("sync requests reach every paired computer on its next poll, even without content edits", async () => {
  const db = testDb()
  const [ws, other] = await listWorkspaces(db, "owner")
  const pair = async (id: string, name: string) => {
    const { token } = await claimPairing(db, (await createPairing(db, "owner", id)).code, name)
    return machineFromToken(db, "Bearer " + token)
  }
  const first = await pair(ws!.id, "Laptop")
  const second = await pair(ws!.id, "Office")
  const isolated = await pair(other!.id, "Other")
  await saveItem(db, "owner", ws!.id, { kind: "instruction", name: "tone.md", body: "Be concise." })
  const poll = { since: 1, applied: 1 }
  assert.equal((await deviceSync(db, first, poll)).items, null)
  await assert.rejects(requestSync(db, "stranger", ws!.id), { status: 404 })
  assert.equal((await requestSync(db, "owner", ws!.id)).revision, 2)
  for (const machine of [first, second]) {
    const result = await deviceSync(db, machine, poll)
    assert.equal(result.items?.[0]?.body, "Be concise.")
    assert.equal((await deviceSync(db, machine, { applied: 2, since: 2 })).items, null)
  }
  assert.equal((await deviceSync(db, isolated, { applied: 0, since: 0 })).items, null)
})
