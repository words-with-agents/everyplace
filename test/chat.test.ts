import assert from "node:assert/strict"
import { test } from "node:test"
import { chatPrompt, chats, claudeConnector } from "../shared/chat.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { listWorkspaces, saveItem } from "../server/utils/loadout.ts"
import { testDb } from "./helpers.ts"

test("chat prompts include only selected text and connection names, never launch data", () => {
  const origin = "https://example.org"
  const prompt = chatPrompt([
    { kind: "skill", name: "notes", body: "Make notes", version: 3 },
    { kind: "instruction", name: "style", body: "In French", version: 1 },
    { kind: "script", name: "test", body: "private script", version: 1 },
    { kind: "connection", name: "Drive", body: "https://private.example", version: 1 },
  ], origin)
  for (const text of ["notes", "v3", "Make notes", "In French", "Drive"]) assert.ok(prompt.includes(text))
  assert.doesNotMatch(prompt, /private/)
  assert.match(chatPrompt([], origin), /https:\/\/example.org\/mcp/)
  for (const chat of Object.values(chats)) assert.equal(new URL(chat.url).search, "")
  const connector = new URL(claudeConnector("A & B", "https://example.org/mcp?a=1&b=2"))
  assert.equal(connector.origin, "https://claude.ai")
  assert.equal(connector.searchParams.get("connectorName"), "A & B")
  assert.equal(connector.searchParams.get("connectorUrl"), "https://example.org/mcp?a=1&b=2")
})

test("OAuth agents only see enabled libraries and cannot fetch private connection URLs or scripts", async () => {
  const db = testDb()
  const [space] = await listWorkspaces(db, "owner")
  const id = space!.id
  const owner = agentLibrary(db, "owner")
  const other = agentLibrary(db, "other")
  const app = await saveItem(db, "owner", id, { kind: "connection", name: "Drive", body: "https://private.example" })
  const script = await saveItem(db, "owner", id, { kind: "script", name: "tool", body: "private" })
  const note = await saveItem(db, "owner", id, { kind: "instruction", name: "style", body: "Be brief" })
  assert.deepEqual(await owner.workspaces(), [])
  await assert.rejects(setAgentAccess(db, "other", id, "publish"), { status: 404 })
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await owner.workspaces()).length, 1)
  assert.deepEqual(await other.workspaces(), [])
  assert.equal(await other.read(id, note.id), undefined)
  assert.equal((await owner.read(id, note.id))?.body, "Be brief")
  assert.equal(await owner.read(id, app.id), undefined)
  assert.equal(await owner.read(id, script.id), undefined)
  assert.equal((await owner.list(id, "content")).length, 1)
  assert.doesNotMatch(JSON.stringify(await owner.list(id, "connections")), /private/)
  await assert.rejects(owner.publish(id, "new", "text"), { status: 403 })
  await setAgentAccess(db, "owner", id, "publish")
  await assert.rejects(other.publish(id, "new", "text"), { status: 404 })
  await assert.rejects(owner.publish(id, "new", "text", { itemId: note.id, version: 1 }), { status: 404 })
  const skill = await owner.publish(id, "new", "text")
  const edit = { itemId: skill.id, version: 1 }
  await owner.publish(id, "new", "updated", edit)
  await assert.rejects(owner.publish(id, "new", "stale", edit), { status: 409 })
  assert.equal((await owner.read(id, skill.id))?.body, "updated")
  await setAgentAccess(db, "owner", id, "off")
  assert.equal(await owner.read(id, skill.id), undefined)
  assert.deepEqual(await owner.list(id, "connections"), [])
})
