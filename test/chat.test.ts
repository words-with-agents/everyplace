import assert from "node:assert/strict"
import { test } from "node:test"
import { sql } from "drizzle-orm"
import { assistantPrompt, chatPrompt, chats, claudeConnector } from "../shared/chat.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { initializeWorkspaces, saveItem } from "../server/utils/everyplace.ts"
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

test("the text for every assistant holds the address of Everyplace and nothing about the person", () => {
  const text = assistantPrompt("https://example.org")
  const addresses = [...new Set(text.match(/https?:[^\s`,]+/g))]
  assert.deepEqual(addresses, ["https://example.org/mcp", claudeConnector("Everyplace", "https://example.org/mcp"), "https://chatgpt.com/plugins", "https://example.org/services?connect=NAME"])
  assert.match(text, /In ChatGPT, a free account can't do this[^\n]* before anything else\. [^\n]*Add custom MCP server/, "nobody starts on steps that their plan does not have")
  assert.match(text, /If the page asks for an address, ask me for the service’s published MCP address/)
  assert.match(text, /In Claude Code or Codex, .*resume this conversation and write ok.*new conversation, ask Everyplace your original question again/)
  assert.match(text, /Never ask me for passwords, keys or codes/)
  assert.match(text, /What I want: $/, "the person goes on writing")
})

test("OAuth agents only see enabled libraries and cannot fetch private connection URLs or scripts", async () => {
  const db = testDb()
  const [space] = await initializeWorkspaces(db, "owner")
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

test("disconnecting an agent removes only that user's refresh grants for the client", async () => {
  const db = testDb()
  await db.run(sql`INSERT INTO user(id, name, email) VALUES ('alice', 'Alice', 'a@example.org'), ('bob', 'Bob', 'b@example.org')`)
  await db.run(sql`INSERT INTO oauth_client(id, client_id, redirect_uris) VALUES ('1', 'chat', '[]'), ('2', 'other', '[]')`)
  await db.run(sql`INSERT INTO oauth_consent(id, client_id, user_id, scopes) VALUES ('grant', 'chat', 'alice', '[]')`)
  await db.run(sql`INSERT INTO oauth_refresh_token(id, token, client_id, user_id, scopes) VALUES
    ('1', 'old', 'chat', 'alice', '[]'), ('2', 'rotated', 'chat', 'alice', '[]'),
    ('3', 'another client', 'other', 'alice', '[]'), ('4', 'another user', 'chat', 'bob', '[]')`)
  await db.run(sql`DELETE FROM oauth_consent WHERE id = 'grant'`)
  const remaining = await db.all<{ id: string }>(sql`SELECT id FROM oauth_refresh_token ORDER BY id`)
  assert.deepEqual(remaining.map(row => row.id), ["3", "4"])
})
