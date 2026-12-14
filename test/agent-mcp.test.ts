import assert from "node:assert/strict"
import { test } from "node:test"
import { defineHandler } from "h3"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp } from "../server/utils/agent-mcp.ts"
import { claimPairing, createPairing, createWorkspace, deviceSync, machineFromToken, saveItem, setPrimary } from "../server/utils/everyplace.ts"
import { testDb } from "./helpers.ts"

function client(db = testDb(), id = "owner") {
  const handler = defineHandler(agentMcp(db, { user: { id }, scopes: [], clientId: "test", clientName: "test" }))
  return async (method: string, params = {}, version = "2025-11-25") => {
    const response = await handler.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        ...version === "2026-07-28" && { "mcp-method": method },
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }))
    assert.equal(response.status, 200)
    const message = await response.json()
    assert.equal(message.error, undefined)
    return message.result
  }
}

test("MCP still negotiates the March 2025 handshake", async () => {
  const version = "2025-03-26"
  const info = await client()("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } }, version)
  assert.equal(info.protocolVersion, version)
  assert.equal(info.serverInfo.name, "everyplace")
})

test("MCP supports discovery for July 2026 clients", async () => {
  const version = "2026-07-28"
  const info = await client()("server/discover", {
    _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} },
  }, version)
  assert.ok(info.supportedVersions.includes(version))
  assert.ok(info.capabilities.tools)
})

test("MCP lists every tool and still validates rules JSON Schema cannot express", async () => {
  const rpc = client()
  const { tools } = await rpc("tools/list")
  const byName = Object.fromEntries(tools.map((tool: { name: string }) => [tool.name, tool]))
  const connections = byName.list_connections
  assert.deepEqual(Object.keys(byName).sort(), [
    "create_skill", "get_doctor", "get_skill", "get_skill_proposal_base", "get_usage", "list_computers", "list_connections",
    "list_workspaces", "propose_skill", "run_doctor", "search_skills", "update_skill",
  ])
  assert.ok(byName.get_usage.inputSchema.properties.day)
  assert.ok(byName.propose_skill.inputSchema.properties.files)
  assert.equal(connections.annotations.readOnlyHint, true)
  assert.deepEqual(connections.inputSchema.required, ["id"])
  const invalidDate = await rpc("tools/call", { name: "get_usage", arguments: { id: "ws_test", day: "2026-02-30" } })
  assert.equal(invalidDate.isError, true)
  assert.match(invalidDate.content[0].text, /Invalid input: day/)
})

test("MCP checks the caller and workspace permissions on every call", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  await saveItem(db, "owner", id, { kind: "connection", name: "Drive", body: "https://private.example" })
  const rpc = client(db)
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args })
  assert.equal((await call("list_connections", { id })).content[0].text, "[]")
  await setAgentAccess(db, "owner", id, "read")
  const other = await client(db, "other")("tools/call", { name: "list_connections", arguments: { id } })
  assert.equal(other.content[0].text, "[]")
  const visible = await call("list_connections", { id })
  assert.equal(JSON.parse(visible.content[0].text)[0].name, "Drive")
  assert.doesNotMatch(JSON.stringify(visible), /private.example/)
  assert.equal((await call("list_connections", { id: 12 })).isError, true)
  const skill = { id, name: "test-skill", body: "Hello" }
  assert.equal((await call("create_skill", skill)).isError, true)
  await setAgentAccess(db, "owner", id, "publish")
  const item = JSON.parse((await call("create_skill", skill)).content[0].text)
  assert.equal(item.version, 1)
  const edit = { ...skill, itemId: item.id, version: 1, body: "Updated" }
  assert.equal(JSON.parse((await call("update_skill", edit)).content[0].text).version, 2)
  assert.equal((await call("update_skill", edit)).isError, true)
})

test("list_computers shows each computer's setup only to agents with access", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const pair = async (name: string) => {
    const { token } = await claimPairing(db, (await createPairing(db, "owner", id)).code, name)
    return machineFromToken(db, `Bearer ${token}`)
  }
  const current = await pair("current")
  const older = await pair("older")
  const setup = { skills: { claude: { everyplace: 4, elsewhere: 0 } }, routing: { claude: "teleproxy" as const, codex: "remote-proxy" as const } }
  await deviceSync(db, current, { applied: 0, since: 0, setup })
  await deviceSync(db, older, { applied: 0, since: 0 })
  await setPrimary(db, "owner", id, current.id, null)
  const call = (user = "owner") => client(db, user)("tools/call", { name: "list_computers", arguments: { id } })
  assert.equal((await call()).content[0].text, "[]")
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await call("other")).content[0].text, "[]")
  const computers = JSON.parse((await call()).content[0].text)
  assert.deepEqual(computers.map(({ lastSeen, ...rest }: { lastSeen: string }) => (assert.ok(Date.parse(lastSeen)), rest)), [
    { id: current.id, name: "current", setup, online: true, primary: true },
    { id: older.id, name: "older", setup: null, online: true, primary: false },
  ])
})

test("Doctor checks access on each call and never returns local file content", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const { token } = await claimPairing(db, (await createPairing(db, "owner", id)).code, "Laptop")
  const machine = () => machineFromToken(db, `Bearer ${token}`)
  const call = (name: string, user = "owner") => client(db, user)("tools/call", { name, arguments: { id } })
  assert.equal((await call("get_doctor")).isError, true)
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await call("run_doctor")).isError, true)
  assert.equal((await machine()).doctor, null)
  await setAgentAccess(db, "owner", id, "publish")
  const run = JSON.parse((await call("run_doctor")).content[0].text)
  assert.equal(run.computers, 1)
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await call("get_doctor", "other")).isError, true)
  const setup = { skills: { codex: { everyplace: 3, elsewhere: 2 } }, routing: { claude: "default" as const, codex: "teleproxy" as const } }
  await deviceSync(db, await machine(), {
    applied: 0, since: 0, setup, jobs: ["private-project"], doctor: { id: run.id, changed: 1 },
    agentFiles: [
      { agent: "codex", instructions: { path: "private-path", exists: true, text: "private-body" } },
      { agent: "claude", instructions: { path: "private-path", exists: false, held: "removed" } },
    ],
    doctorMcp: { codex: { configured: 1, executor: 1 }, claude: null, antigravity: null },
  })
  const response = (await call("get_doctor")).content[0].text
  assert.doesNotMatch(response, /private-/)
  const { computers, findings } = JSON.parse(response)
  assert.deepEqual(computers[0].setup, setup)
  assert.equal(computers[0].doctor.result.changed, 1)
  assert.equal(computers[0].agents[0].mcp.executor, 1)
  assert.equal(computers[0].agents[1].instructions, "removed")
  assert.match(findings[0].title, /changes on disk/)
  assert.match(findings[1].title, /MCP settings/)
  await setAgentAccess(db, "owner", id, "off")
  assert.equal((await call("get_doctor")).isError, true)
})
