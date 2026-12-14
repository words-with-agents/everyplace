import assert from "node:assert/strict"
import { test } from "node:test"
import { setAgentAccess, listAgentAccess } from "../server/utils/agent-library.ts"
import { initializeWorkspaces, listWorkspaces } from "../server/utils/everyplace.ts"
import { answerConsent, nothingEnabled, type Access } from "../app/utils/consent-access.ts"
import { testDb } from "./helpers.ts"

async function consentPage(accept: boolean, choices: Record<string, Access>) {
  const db = testDb()
  const [personal, work] = await initializeWorkspaces(db, "owner")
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

test("Allow does not authorize the agent after a partial save", async () => {
  const answers: boolean[] = []
  const applied: string[] = []
  const workspaces = [{ id: "a", name: "A", access: "off" as const }, { id: "b", name: "B", access: "off" as const }]
  const result = await answerConsent({
    accept: true, workspaces, choices: { a: "read", b: "publish" },
    save: async (id) => {
      if (id === "a") throw new Error("offline")
      applied.push(id)
    },
    consent: async (value) => { answers.push(value); return {} },
  })
  assert.equal(result, "save-failed")
  assert.deepEqual(answers, [])
  assert.deepEqual(applied, ["b"])
})

test("An unavailable or empty listing blocks Allow but not Deny", async () => {
  const answers: boolean[] = []
  const inputs = {
    choices: {},
    save: async () => assert.fail("No levels should be saved"),
    consent: async (value: boolean) => { answers.push(value); return {} },
  }
  assert.equal(await answerConsent({ ...inputs, accept: true, workspaces: undefined }), "load-failed")
  await answerConsent({ ...inputs, accept: false, workspaces: undefined })
  assert.equal(await answerConsent({ ...inputs, accept: true, workspaces: [] }), "load-failed")
  await answerConsent({ ...inputs, accept: false, workspaces: [] })
  assert.deepEqual(answers, [false, false])
})

test("Listing consent access only reads the signed-in user's existing workspaces", async () => {
  const db = testDb()
  await initializeWorkspaces(db, "other")
  assert.deepEqual(await listAgentAccess(db, "owner"), [])
  assert.deepEqual(await listWorkspaces(db, "owner"), [])
})

test("A first-time user can set access for default workspaces before approving", async () => {
  const db = testDb()
  assert.deepEqual(await listAgentAccess(db, "owner"), [])
  await initializeWorkspaces(db, "owner")
  const workspaces = await listAgentAccess(db, "owner")
  assert.deepEqual(workspaces.map(({ name, access }) => [name, access]), [["Personal", "off"], ["Work", "off"]])
  const result = await answerConsent({
    accept: true,
    workspaces,
    choices: { [workspaces[0]!.id]: "read" },
    save: (id, access) => setAgentAccess(db, "owner", id, access),
    consent: async (accept) => {
      assert.equal(accept, true)
      assert.deepEqual((await listAgentAccess(db, "owner")).map(({ access }) => access), ["read", "off"])
      return "approved"
    },
  })
  assert.equal(result, "approved")
})

test("the page warns only when every workspace is off", () => {
  const workspaces = [{ id: "a", name: "A", access: "off" as const }, { id: "b", name: "B", access: "read" as const }]
  assert.equal(nothingEnabled(workspaces, {}), false)
  assert.equal(nothingEnabled(workspaces, { b: "off" }), true)
  assert.equal(nothingEnabled(workspaces, { a: "publish", b: "off" }), false)
})
