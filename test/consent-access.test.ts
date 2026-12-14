import assert from "node:assert/strict"
import { test } from "node:test"
import { setAgentAccess, listAgentAccess } from "../server/utils/agent-library.ts"
import { answerConsent, nothingEnabled, type Access } from "../app/utils/consent-access.ts"
import { testDb } from "./helpers.ts"

async function consentPage(accept: boolean, choices: Record<string, Access>) {
  const db = testDb()
  const [personal, work] = (await listAgentAccess(db, "owner"))
  await setAgentAccess(db, "owner", work!.id, "read")
  const workspaces = await listAgentAccess(db, "owner")
  const answers: boolean[] = []
  const result = await answerConsent({
    accept,
    workspaces,
    choices: { [personal!.id]: choices.personal!, [work!.id]: choices.work! },
    save: (id, access) => setAgentAccess(db, "owner", id, access),
    consent: async (value) => { answers.push(value); return { data: { url: "https://agent.example/cb" } } },
  })
  return { result, answers, after: (await listAgentAccess(db, "owner")).map(w => w.access) }
}

test("Deny leaves every workspace's agent access unchanged", async () => {
  const { answers, after } = await consentPage(false, { personal: "publish", work: "off" })
  assert.deepEqual(answers, [false])
  assert.deepEqual(after, ["off", "read"])
})

test("Allow saves the chosen levels before authorizing", async () => {
  const { answers, after } = await consentPage(true, { personal: "publish", work: "off" })
  assert.deepEqual(answers, [true])
  assert.deepEqual(after, ["publish", "off"])
})

test("Allow does not authorize the agent when a save fails", async () => {
  const answers: boolean[] = []
  const workspaces = [{ id: "a", name: "A", access: "off" as const }]
  const result = await answerConsent({
    accept: true, workspaces, choices: { a: "read" },
    save: async () => { throw new Error("offline") },
    consent: async (value) => { answers.push(value); return {} },
  })
  assert.equal(result, "save-failed")
  assert.deepEqual(answers, [])
})

test("the page warns only when every workspace is off", () => {
  const workspaces = [{ id: "a", name: "A", access: "off" as const }, { id: "b", name: "B", access: "read" as const }]
  assert.equal(nothingEnabled(workspaces, {}), false)
  assert.equal(nothingEnabled(workspaces, { b: "off" }), true)
  assert.equal(nothingEnabled(workspaces, { a: "publish", b: "off" }), false)
})
