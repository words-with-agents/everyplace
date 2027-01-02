import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { defineHandler } from "h3"
import * as schema from "../server/databases/default/everyplace.ts"
import { user } from "../server/databases/default/auth.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { saveUsageFromToken, setAgentUsageAccess } from "../server/utils/usage.ts"
import { saveWorkflowsFromToken } from "../server/utils/workflows.ts"
import { saveLimitationsFromToken, workspaceLimitations } from "../server/utils/limitations.ts"
import { agentMcp, type BuiltInSkill } from "../server/utils/agent-mcp.ts"
import { getWorkspace, listWorkspaces, createWorkspace, deviceSync, machineFromToken, saveItem, setPrimary, updateMachine } from "../server/utils/everyplace.ts"
import { skillLibrary, skillLog } from "../server/utils/skill-library.ts"
import { testDb, pairComputer, byId } from "./helpers.ts"

function client(db = testDb(), id = "owner", productAdmins = "", builtInSkills: BuiltInSkill[] = []) {
  const handler = defineHandler(agentMcp(db, { user: { id }, scopes: [], clientId: "test", clientName: "test" }, productAdmins, builtInSkills))
  return async (method: string, params: { name?: string, [key: string]: unknown } = {}, version = "2025-11-25") => {
    const response = await handler.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        ...version === "2026-07-28" && { "mcp-method": method, ...params.name && { "mcp-name": params.name } },
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }))
    assert.equal(response.status, 200)
    const message = await response.json()
    if (message.error) throw new Error(message.error.message)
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
  const _meta = { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} }
  const rpc = client()
  const info = await rpc("server/discover", { _meta }, version)
  assert.ok(info.supportedVersions.includes(version))
  assert.ok(info.capabilities.tools)
  const call = await rpc("tools/call", { name: "list_workspaces", arguments: {}, _meta }, version)
  assert.deepEqual([call.resultType, call.isError, call.content[0].text], ["complete", false, "[]"])
})

test("MCP lists every tool and still validates rules JSON Schema cannot express", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, true)
  const rpc = client(db)
  const { tools } = await rpc("tools/list")
  assert.doesNotMatch(JSON.stringify(tools), /teleproxy/i)
  const byName = Object.fromEntries(tools.map((tool: { name: string }) => [tool.name, tool]))
  for (const tool of tools) {
    assert.ok(tool.title, tool.name)
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", tool.name)
  }
  const connections = byName.list_connections
  assert.deepEqual(Object.keys(byName).sort(), [
    "create_skill", "get_actions", "get_agent_settings", "get_doctor", "get_my_limitations", "get_skill", "get_skill_proposal_base", "get_tool_friction", "get_usage", "get_workflows", "list_computers", "list_connections",
    "list_history", "list_workspaces", "propose_skill", "report_limitation", "run_doctor", "search_skills", "set_agent_setting", "set_computer_icon", "set_computer_use", "set_history_retention", "set_workspace_logo", "update_instruction", "update_skill",
  ])
  assert.ok(byName.get_usage.inputSchema.properties.day)
  assert.ok(byName.propose_skill.inputSchema.properties.files)
  assert.equal(connections.annotations.readOnlyHint, true)
  for (const name of ["get_actions", "get_doctor", "get_my_limitations", "list_computers", "list_history", "list_connections", "search_skills", "get_skill", "get_skill_proposal_base", "get_usage", "get_workflows", "get_tool_friction"])
    assert.ok(!byName[name].inputSchema.required?.includes("id"))
  for (const name of ["create_skill", "update_skill", "update_instruction", "set_agent_setting", "set_history_retention", "get_agent_settings", "propose_skill", "run_doctor", "report_limitation"])
    assert.ok(byName[name].inputSchema.required.includes("id"))
  const invalidDate = await rpc("tools/call", { name: "get_usage", arguments: { id: "ws_test", day: "2026-02-30" } })
  assert.equal(invalidDate.isError, true)
  assert.match(invalidDate.content[0].text, /Invalid arguments for get_usage: day/)
})

test("MCP infers only the caller's single enabled workspace and only for reads", async () => {
  const db = testDb()
  const personal = await createWorkspace(db, "owner", "Personal")
  const work = await createWorkspace(db, "owner", "Work")
  const other = await createWorkspace(db, "other", "Other")
  await setAgentAccess(db, "other", other.id, "read")
  await saveItem(db, "owner", personal.id, { kind: "connection", name: "Drive", body: "https://private.example" })
  const rpc = client(db)
  const call = (name: string, args = {}) => rpc("tools/call", { name, arguments: args })
  assert.match((await call("list_connections")).content[0].text, /enable/i)
  await setAgentAccess(db, "owner", personal.id, "publish")
  assert.match((await call("list_connections")).content[0].text, /Drive/)
  assert.equal((await call("create_skill", { name: "example", body: "Hello" })).isError, true)
  await setAgentAccess(db, "owner", work.id, "read")
  const ambiguous = await call("list_connections")
  assert.equal(ambiguous.isError, true)
  assert.match(ambiguous.content[0].text, /list_workspaces/)
  assert.doesNotMatch(ambiguous.content[0].text, /Drive/)
  assert.equal((await call("list_connections", { id: work.id })).content[0].text, "[]")
  await setAgentAccess(db, "owner", personal.id, "off")
  assert.equal((await call("list_connections")).content[0].text, "[]")
})

test("skill search matches descriptions only in the selected workspace and keeps bodies out of the results", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const work = await createWorkspace(db, "owner", "Work")
  await setAgentAccess(db, "owner", id, "read")
  const body = "\uFEFF---\r\nname: weekly\r\ndescription: Summarize decisions\r\n---\r\nPrivate notes"
  const weekly = await saveItem(db, "owner", id, { kind: "skill", name: "weekly", body })
  await saveItem(db, "owner", work.id, { kind: "skill", name: "weekly", body })
  const note = await saveItem(db, "owner", id, { kind: "instruction", name: "style", body })
  const rpc = client(db)
  async function search(query?: string) {
    const reply = await rpc("tools/call", { name: "search_skills", arguments: { query } })
    return JSON.parse(reply.content[0].text)
  }
  const skill = { id: weekly.id, name: "weekly", kind: "skill", version: 1 }
  const instruction = { id: note.id, name: "style", kind: "instruction", version: 1 }
  assert.deepEqual(await search(), [instruction, skill])
  assert.deepEqual(await search("decisions WEEK"), [{ ...skill, description: "Summarize decisions" }])
  assert.deepEqual(await search("summarize"), [{ ...skill, description: "Summarize decisions" }])
  assert.deepEqual(await search("style"), [instruction])
  assert.deepEqual(await search("private"), [])
})

test("implicit reads keep item and usage permissions", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const skill = await saveItem(db, "owner", id, { kind: "skill", name: "notes", body: "Summarize" })
  await setAgentAccess(db, "owner", id, "read")
  const rpc = client(db)
  const call = (name: string, args = {}) => rpc("tools/call", { name, arguments: args })
  assert.match((await call("search_skills", { query: "note" })).content[0].text, /notes/)
  assert.match((await call("get_skill", { itemId: skill.id })).content[0].text, /Summarize/)
  assert.equal((await call("get_skill", {})).isError, true)
  const second = await createWorkspace(db, "owner", "Work")
  await setAgentAccess(db, "owner", second.id, "publish")
  assert.equal((await call("get_skill_proposal_base", { itemId: skill.id })).isError, true)
  assert.equal((await call("get_skill_proposal_base", { id, itemId: skill.id })).isError, true)
  await setAgentAccess(db, "owner", second.id, "off")
  assert.equal((await call("get_usage")).isError, true)
  await setAgentUsageAccess(db, "owner", id, true)
  assert.deepEqual(JSON.parse((await call("get_usage")).content[0].text), { snapshot: null, nextPage: null })
})

test("usage pagination stays with the workspace selected on the first page", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const work = await createWorkspace(db, "owner", "Work")
  await setAgentAccess(db, "owner", id, "read")
  await setAgentUsageAccess(db, "owner", id, true)
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  const now = Date.now()
  for (const updatedAt of [now - 86_400_000, now])
    await saveUsageFromToken(db, byId(machineId), { day: new Date(updatedAt).toISOString().slice(0, 10), updatedAt, rows: [] }, now)
  const rpc = client(db)
  const usage = (args = {}) => rpc("tools/call", { name: "get_usage", arguments: args })
  const first = JSON.parse((await usage()).content[0].text)
  assert.equal(first.id, id)
  assert.equal(first.nextPage, 2)
  assert.equal((await usage({ id: first.id, page: first.nextPage })).isError, false)
  await setAgentAccess(db, "owner", id, "off")
  await setAgentAccess(db, "owner", work.id, "read")
  await setAgentUsageAccess(db, "owner", work.id, true)
  assert.equal((await usage({ page: first.nextPage })).isError, true)
  assert.equal((await usage({ id: first.id, page: first.nextPage })).isError, true)
})

test("workflow tools paginate a granted workspace without exposing machines or accepting arbitrary filters", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  const now = Date.now()
  const rows = Array.from({ length: 21 }, (_, i) => ({
    source: "gateway" as const, intent: "read" as const, actor: "agent" as const, server: "docs", tool: "read_" + i,
    runs: 1, attempts: 2, failures: 1, failedRuns: 1, recoveredRuns: 1, unknown: 0, skipped: 0, repeatedRuns: 1,
    confirmed: 0, pending: 0, unattributed: 0, emptySearches: 0, toolErrors: 1, transportErrors: 0, durationMs: 200,
  }))
  await saveWorkflowsFromToken(db, byId(machineId), { day: new Date(now).toISOString().slice(0, 10), updatedAt: now, workflows: { version: 1, rows } })
  const rpc = client(db)
  const call = (name: string, args = {}) => rpc("tools/call", { name, arguments: args })
  await setAgentAccess(db, "owner", id, "read")
  for (const name of ["get_workflows", "get_tool_friction"]) {
    assert.equal((await call(name)).isError, true)
    await setAgentUsageAccess(db, "owner", id, true)
    const first = JSON.parse((await call(name, { days: 7, server: "docs" })).content[0].text)
    assert.equal(first.id, id)
    assert.equal(first.nextPage, 2)
    assert.equal(first.rows.length, 20)
    assert.equal(first.rows[0].recoveredRuns, 1)
    assert.equal(first.coverage.reportingMachines, 1)
    assert.ok(!JSON.stringify(first).includes(machineId))
    assert.equal((await call(name, { page: 2 })).isError, true)
    assert.equal((await call(name, { machineId })).isError, true)
    assert.equal((await call(name, { days: 90 })).isError, true)
    const last = JSON.parse((await call(name, { id, page: 2 })).content[0].text)
    assert.equal(last.rows.length, 1)
    assert.equal(last.nextPage, null)
    await setAgentUsageAccess(db, "owner", id, false)
    assert.equal((await call(name, { id, page: 2 })).isError, true)
  }
})

test("MCP checks the caller and workspace permissions on every call", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  await saveItem(db, "owner", id, { kind: "connection", name: "Drive", body: "https://private.example" })
  const rpc = client(db)
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args })
  assert.equal((await call("list_connections", { id })).content[0].text, "[]")
  const disabled = (await rpc("tools/list")).tools
  assert.match(disabled[0].description, /OAuth consent page.*Library settings/)
  await setAgentAccess(db, "owner", id, "read")
  const other = await client(db, "other")("tools/call", { name: "list_connections", arguments: { id } })
  assert.equal(other.content[0].text, "[]")
  const visible = await call("list_connections", { id })
  assert.equal(JSON.parse(visible.content[0].text)[0].name, "Drive")
  assert.doesNotMatch(JSON.stringify(visible), /private.example/)
  assert.equal((await call("list_connections", { id: 12 })).isError, true)
  const skill = { id, name: "test-skill", body: "Hello" }
  const { tools } = await rpc("tools/list")
  assert.ok(tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint))
  assert.ok(tools.some((tool: { name: string }) => tool.name === "get_doctor"))
  assert.ok(!tools.some((tool: { name: string }) => tool.name === "run_doctor"))
  assert.match(tools[0].description, /Read and publish/)
  const second = await createWorkspace(db, "owner", "Second")
  await setAgentAccess(db, "owner", second.id, "publish")
  assert.ok((await rpc("tools/list")).tools.some((tool: { name: string }) => tool.name === "run_doctor"))
  assert.match((await call("run_doctor", { id })).content[0].text, /Publish access required/)
  const denied = await call("create_skill", skill)
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /Nothing changed.*Read and publish/)
  assert.equal((await call("search_skills", { id })).content[0].text, "[]")
  await setAgentAccess(db, "owner", id, "publish")
  const item = JSON.parse((await call("create_skill", skill)).content[0].text)
  assert.equal(item.version, 1)
  const edit = { ...skill, itemId: item.id, version: 1, body: "Updated" }
  assert.equal(JSON.parse((await call("update_skill", edit)).content[0].text).version, 2)
  assert.equal((await call("update_skill", edit)).isError, true)
})

test("an agent with publish access edits an instruction and single settings, and no other script", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const note = await saveItem(db, "owner", id, { kind: "instruction", name: "fleet.md", body: "Batch reads." })
  const profiles = {
    laptop: { codex: { model_provider: "everyplace", model_auto_compact_token_limit: 200000 }, claude: { promptCacheTtl: "1h", env: { CLAUDE_CODE_SUBAGENT_MODEL: "claude-fable-5-2" } } },
    server: { codex: { model_reasoning_effort: "high" } },
  }
  const settings = await saveItem(db, "owner", id, { kind: "script", name: "agent-settings.json", body: JSON.stringify(profiles, null, 2) + "\n" })
  await saveItem(db, "owner", id, { kind: "script", name: "deploy.sh", body: "echo private" })
  const rpc = client(db)
  const call = async (name: string, args: object) => {
    const result = await rpc("tools/call", { name, arguments: args })
    return { isError: result.isError, text: result.content[0].text as string }
  }
  await setAgentAccess(db, "owner", id, "read")
  const rule = { id, itemId: note.id, version: 1, body: "Batch reads and commands." }
  assert.doesNotMatch(JSON.stringify((await rpc("tools/list")).tools), /update_instruction|agent_setting|set_history_retention/)
  await setAgentAccess(db, "owner", id, "publish")

  assert.deepEqual(JSON.parse((await call("update_instruction", rule)).text), { id: note.id, name: "fleet.md", version: 2 })
  assert.equal(JSON.parse((await call("get_skill", { id, itemId: note.id })).text).body, rule.body)
  assert.match((await call("update_instruction", rule)).text, /saved this item after you opened it.*Read the latest version/)
  assert.match((await call("update_instruction", { ...rule, itemId: settings.id })).text, /Instruction unavailable/)

  const read = async () => JSON.parse((await call("get_agent_settings", { id })).text)
  assert.deepEqual([(await read()).id, (await read()).name, (await read()).version], [settings.id, "agent-settings.json", 1])
  const set = (profile: string, agent: string, key: string, value: unknown) => call("set_agent_setting", { id, profile, agent, key, value })
  // Each refusal would leave a computer unable to apply its profile, or reach a setting agents never change.
  for (const [args, reason] of [
    [["desktop", "codex", "model_auto_compact_token_limit", 120000], /No settings profile named desktop\. Profiles: laptop, server/],
    [["server", "codex", "model_auto_compact_token_limit", 120000], /Profile server does not set model_auto_compact_token_limit/],
    [["server", "claude", "promptCacheTtl", "5m"], /Profile server does not set promptCacheTtl/],
    [["laptop", "codex", "model_provider", "other"], /Agents cannot change model_provider/],
    [["laptop", "claude", "hooks", "rm -rf"], /Agents cannot change hooks/],
    [["laptop", "claude", "ANTHROPIC_BASE_URL", "https://example.test"], /Agents cannot change ANTHROPIC_BASE_URL/],
    [["laptop", "codex", "model_auto_compact_token_limit", "120000"], /"120000" is not a value model_auto_compact_token_limit accepts\. It is 200000 now/],
    [["server", "codex", "model_reasoning_effort", "extreme"], /"extreme" is not a value/],
    [["__proto__", "codex", "model", "x"], /No settings profile named __proto__/],
  ] as const) {
    const refused = await set(...args)
    assert.equal(refused.isError, true)
    assert.match(refused.text, /^Nothing changed\. /)
    assert.match(refused.text, reason)
  }
  assert.match((await call("set_agent_setting", { id, profile: "laptop", agent: "codex", key: "model", value: { a: 1 } })).text, /Invalid arguments/)
  assert.equal((await read()).version, 1)

  assert.deepEqual(JSON.parse((await set("laptop", "codex", "model_auto_compact_token_limit", 120000)).text),
    { id: settings.id, name: "agent-settings.json", version: 2, profile: "laptop", agent: "codex", key: "model_auto_compact_token_limit", value: 120000, from: 200000 })
  assert.equal(JSON.parse((await set("laptop", "claude", "CLAUDE_CODE_SUBAGENT_MODEL", "claude-opus-5-5")).text).version, 3)
  profiles.laptop.codex.model_auto_compact_token_limit = 120000
  profiles.laptop.claude.env.CLAUDE_CODE_SUBAGENT_MODEL = "claude-opus-5-5"
  assert.equal((await read()).body, JSON.stringify(profiles, null, 2) + "\n")
  const keep = (days: number, confirm = true) => call("set_history_retention", { id, days, confirm })
  for (const days of [0, 29, 30.5, 3651]) assert.equal((await keep(days)).isError, true)
  assert.equal((await keep(365, false)).isError, true)
  assert.equal(JSON.parse((await keep(365)).text).version, 4)
  assert.equal(JSON.parse((await keep(365)).text).version, 4)
  assert.match((await keep(184)).text, /can only increase/)
  assert.equal(JSON.parse((await keep(730)).text).from, 365)
  assert.deepEqual(JSON.parse((await read()).body), { ...profiles, _historyDays: 730 })
  await assert.rejects(client(db, "other")("tools/call", { name: "set_agent_setting", arguments: { id, profile: "laptop", agent: "codex", key: "model", value: "x" } }), /Unknown tool/)
})

test("list_computers shows each computer's setup only to agents with access", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const pair = async (name: string, skillsOnly = false) => {
    const { token } = await pairComputer(db, "owner", id, name, skillsOnly)
    return machineFromToken(db, `Bearer ${token}`)
  }
  const current = await pair("current", true)
  const older = await pair("older")
  const instructions = async () => (await client(db)("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).instructions
  const cua = { preference: "available", instructions: "Use the work profile" } as const
  await updateMachine(db, "owner", id, older.id, { cua })
  assert.doesNotMatch(await instructions(), /list_computers/)
  const setup = { skills: { claude: { everyplace: 4, elsewhere: 0 } }, routing: { claude: "teleproxy" as const, codex: "remote-proxy" as const } }
  await deviceSync(db, current, { applied: 0, since: 0, setup })
  await deviceSync(db, older, { applied: 0, since: 0 })
  await setPrimary(db, "owner", id, current.id, null)
  const call = (user = "owner") => client(db, user)("tools/call", { name: "list_computers", arguments: { id } })
  assert.equal((await call()).content[0].text, "[]")
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await call("other")).content[0].text, "[]")
  assert.match(await instructions(), /desktop app.*call list_computers/)
  assert.doesNotMatch(await instructions(), /Use the work profile/)
  const implicit = await client(db)("tools/call", { name: "list_computers", arguments: {} })
  assert.equal(implicit.content[0].text, (await call()).content[0].text)
  const computers = JSON.parse(implicit.content[0].text)
  assert.deepEqual(computers.map(({ lastSeen, ...rest }: { lastSeen: string }) => (assert.ok(Date.parse(lastSeen)), rest)), [
    { id: current.id, name: "current", skillsOnly: true, setup, online: true, primary: true },
    { id: older.id, name: "older", skillsOnly: false, setup: null, online: true, primary: false, cua },
  ])
  await updateMachine(db, "owner", id, older.id, { cua: null })
  assert.doesNotMatch(await instructions(), /list_computers/)
  assert.ok(!("cua" in JSON.parse((await call()).content[0].text)[1]))
})

test("computer use edits require profile publish access and keep per-computer text out of startup instructions", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const other = await createWorkspace(db, "owner", "Second")
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  const limited = await pairComputer(db, "owner", id, "Limited", true)
  const rpc = client(db)
  const set = (cua: unknown, override = {}) => rpc("tools/call", { name: "set_computer_use", arguments: { id, machineId, cua, ...override } })
  const read = async () => JSON.parse((await rpc("tools/call", { name: "list_computers", arguments: { id } })).content[0].text)[0].cua
  const cua = { preference: "preferred", instructions: "x".repeat(1000) }
  await setAgentAccess(db, "owner", other.id, "publish")
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await set(cua)).isError, true)
  assert.equal((await set(cua, { id: other.id })).isError, true)
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, true)
  assert.equal((await set(cua, { machineId: limited.machineId })).isError, true)
  assert.equal((await set({ ...cua, instructions: cua.instructions + "!" })).isError, true)
  assert.equal((await set(cua)).isError, false)
  assert.deepEqual(await read(), cua)
  const { instructions } = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })
  assert.ok(instructions.length <= 235)
  assert.match(instructions, /list_computers.*report_limitation.*continue\.$/)
  assert.doesNotMatch(instructions, /xxx/)
  assert.equal((await set({ preference: "available" })).isError, false)
  assert.deepEqual(await read(), { preference: "available", instructions: "" })
  assert.equal((await set(null)).isError, false)
  assert.equal(await read(), undefined)
})

test("list_history shows a profile's changes only to agents with access, with the agent as actor", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const call = (name: string, args: object, user = "owner") => client(db, user)("tools/call", { name, arguments: { id, ...args } })
  assert.equal((await call("list_history", {})).isError, true)
  await setAgentAccess(db, "owner", id, "publish")
  assert.equal((await call("list_history", {}, "other")).isError, true)
  await call("set_workspace_logo", { logo: null })
  const { entries } = JSON.parse((await call("list_history", { area: "config" })).content[0].text)
  assert.deepEqual(entries.map((e: { type: string; actor: string }) => [e.type, e.actor]), [["workspace.updated", "agent:test"]])
})

test("Doctor checks access on each call and never returns local file content", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const { token } = await pairComputer(db, "owner", id, "Laptop")
  const machine = () => machineFromToken(db, `Bearer ${token}`)
  const call = (name: string, user = "owner") => client(db, user)("tools/call", { name, arguments: { id } })
  assert.equal((await call("get_doctor")).isError, true)
  await setAgentAccess(db, "owner", id, "read")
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
    doctorFiles: { settings: "conflict", skills: { required: 2, protected: 1, issues: 1 } },
    doctorDisk: { atLeast: 0, atMost: 8192, entries: 3, complete: true, mirrors: 7 },
  })
  const response = (await call("get_doctor")).content[0].text
  assert.equal((await client(db)("tools/call", { name: "get_doctor", arguments: {} })).content[0].text, response)
  assert.doesNotMatch(response, /private-/)
  const { computers, findings } = JSON.parse(response)
  assert.deepEqual(computers[0].setup, setup)
  assert.equal(computers[0].doctor.result.changed, 1)
  assert.deepEqual(computers[0].doctor.result.disk, { atLeast: 0, atMost: 8192, entries: 3, complete: true, mirrors: 7 })
  assert.equal(computers[0].agents[0].mcp.executor, 1)
  assert.equal(computers[0].agents[1].instructions, "removed")
  assert.match(findings[0].title, /changes on disk/)
  assert.match(findings[1].title, /MCP settings/)
  assert.equal(computers[0].doctor.result.files?.skills.protected, 1)
  assert.equal(findings[2].view, "scripts")
  assert.equal(findings[3].view, "skills")
  await setAgentAccess(db, "owner", id, "publish")
  const retry = JSON.parse((await call("run_doctor")).content[0].text)
  await deviceSync(db, await machine(), {
    applied: 0, since: 0, setup, doctor: { id: retry.id, changed: 0 },
    doctorFiles: { settings: "synced", historyDays: 365, skills: null },
  })
  const verified = JSON.parse((await call("get_doctor")).content[0].text)
  assert.equal(verified.computers[0].doctor.result.files.historyDays, 365)
  await setAgentAccess(db, "owner", id, "off")
  assert.equal((await call("get_doctor")).isError, true)
})

test("Doctor prefers memory pressure to free bytes and falls back for older clients", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const { token } = await pairComputer(db, "owner", id, "Laptop")
  await setAgentAccess(db, "owner", id, "read")
  const setup = { skills: {}, routing: { claude: "default" as const, codex: "default" as const } }
  for (const [memoryPressure, memoryFree, expected] of [
    ["normal", 1024, false], ["warning", 2 ** 31, true], ["critical", 1024, true], [undefined, 1024, true],
  ] as const) {
    await deviceSync(db, await machineFromToken(db, `Bearer ${token}`), { applied: 0, since: 0, memoryPressure, memoryFree, setup })
    const response = await client(db)("tools/call", { name: "get_doctor", arguments: { id } })
    assert.equal(JSON.parse(response.content[0].text).findings.length, Number(expected), memoryPressure)
  }
})

const folder = (step: string) => ({
  name: "checkout",
  body: `---\nname: checkout\ndescription: Check orders\n---\n${step}`,
  files: { "references/test.md": `Test ${step}`, "scripts/run.sh": "echo ok" },
})

async function folderSpace() {
  const db = testDb()
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.org", emailVerified: true })
  const { id } = await createWorkspace(db, "owner", "First")
  await setAgentAccess(db, "owner", id, "publish")
  return { db, id }
}

test("MCP publishes, reads and edits a whole skill folder that reaches paired computers", async () => {
  const { db, id } = await folderSpace()
  const rpc = client(db)
  const call = async (name: string, args: object) => {
    const response = await rpc("tools/call", { name, arguments: args })
    return { ...response, data: response.isError ? response.content[0].text : JSON.parse(response.content[0].text) }
  }
  const created = await call("create_skill", { id, ...folder("one") })
  assert.equal(created.isError, false, String(created.data))
  assert.equal(created.data.version, 1)
  const read = await call("get_skill", { id, itemId: created.data.id })
  assert.deepEqual(read.data.files, folder("one").files)

  const machine = await machineFromToken(db, `Bearer ${(await pairComputer(db, "owner", id, "Home")).token}`)
  const synced = await deviceSync(db, machine, { since: -1, applied: -1, skillTargets: true, skillFiles: true })
  assert.deepEqual(synced.items?.[0]?.files, folder("one").files)

  const edit = { id, itemId: created.data.id, version: 1, ...folder("two") }
  assert.equal((await call("update_skill", edit)).data.version, 2)
  assert.deepEqual((await call("get_skill", { id, itemId: created.data.id })).data.files, folder("two").files)
  assert.equal((await call("update_skill", edit)).isError, true)
  // A body-only edit never drops the files of a skill that has them.
  assert.equal((await call("update_skill", { id, itemId: created.data.id, version: 2, name: "checkout", body: "Plain" })).isError, true)
  assert.deepEqual((await call("get_skill", { id, itemId: created.data.id })).data.files, folder("two").files)
  const plain = await call("create_skill", { id, name: "plain-skill", body: "Hello" })
  assert.deepEqual((await call("get_skill", { id, itemId: plain.data.id })).data.files, {})
})

test("MCP names a design sheet, leaves its content out and keeps it through edits and proposals", async () => {
  const { db, id } = await folderSpace()
  const rpc = client(db)
  const call = async (name: string, args: object) => {
    const response = await rpc("tools/call", { name, arguments: args })
    assert.equal(response.isError, false, response.content[0].text)
    return JSON.parse(response.content[0].text)
  }
  const sheet = { "design-sheet.html": "<title>Sheet</title>" }
  const { files, ...skill } = folder("one")
  const { id: itemId } = await call("create_skill", { id, ...skill, files: { ...files, ...sheet } })
  const library = await skillLibrary(db, "owner", id)
  const saved = async () => (await library.show(itemId)).release.files

  for (const tool of ["get_skill", "get_skill_proposal_base"]) {
    const read = await call(tool, { id, itemId })
    assert.deepEqual(read.files, files)
    assert.deepEqual(read.omitted, ["design-sheet.html"])
  }
  await call("update_skill", { id, itemId, version: 1, ...folder("two") })
  assert.deepEqual(await saved(), { ...folder("two").files, ...sheet })
  await call("propose_skill", { id, itemId, version: 2, ...folder("three") })
  const { proposals } = await library.show(itemId)
  assert.deepEqual(proposals[0]!.files, { ...folder("three").files, ...sheet })
  const redrawn = { ...files, "design-sheet.html": "<title>New</title>" }
  await call("update_skill", { id, itemId, version: 2, ...skill, files: redrawn })
  assert.deepEqual(await saved(), redrawn)

  for (const [name, args] of [["update_skill", { itemId, version: 3 }], ["propose_skill", { itemId, version: 3 }], ["create_skill", {}]] as const) {
    const refused = await rpc("tools/call", { name, arguments: { id, ...skill, ...args, files: { "Design-Sheet.html": "<title>Sheet</title>" } } })
    assert.deepEqual([refused.isError, refused.content[0].text], [true, "Name the design sheet design-sheet.html, in lowercase, not Design-Sheet.html."])
  }
  assert.deepEqual(await saved(), redrawn)

  const { id: alone } = await call("create_skill", { id, name: "alone", body: skill.body.replace("name: checkout", "name: alone"), files: sheet })
  const again = folder("two").body.replace("name: checkout", "name: alone")
  await call("update_skill", { id, itemId: alone, version: 1, name: "alone", body: again })
  const { release } = await library.show(alone)
  assert.deepEqual([release.body, release.files], [again, sheet])
})

test("MCP finds and reads skills that come with Everyplace, after a profile's own", async () => {
  const { db, id } = await folderSpace()
  const path = "plugins/everyplace/skills/design-sheet/"
  const builtIn: BuiltInSkill = {
    id: "it_designsheet", name: "design-sheet", body: readFileSync(path + "SKILL.md", "utf8"),
    files: { "assets/template.html": readFileSync(path + "assets/template.html", "utf8") },
  }
  const rpc = client(db, "owner", "", [builtIn])
  const call = async (name: string, args: object) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text)
  assert.deepEqual(await call("search_skills", { id }), [])
  const [found] = await call("search_skills", { id, query: "design system" })
  assert.equal(found.builtIn, true)
  assert.deepEqual(await call("get_skill", { id, itemId: found.id }), builtIn)

  const stranger = client(db, "stranger", "", [builtIn])
  const alone = async (name: string, args: object) => JSON.parse((await stranger("tools/call", { name, arguments: args })).content[0].text)
  assert.deepEqual(await alone("search_skills", { query: "design system" }), [found])
  assert.deepEqual(await alone("get_skill", { itemId: found.id }), builtIn)
  for (const args of [{}, { query: "invoices" }]) assert.equal((await stranger("tools/call", { name: "search_skills", arguments: args })).isError, true)

  // Saving a copy proves the shipped folder passes the checks every skill must pass.
  const { id: itemId } = await call("create_skill", { id, name: builtIn.name, body: builtIn.body, files: builtIn.files })
  assert.deepEqual((await call("search_skills", { id, query: "design system" })).map((item: { id: string }) => item.id), [itemId])
  await call("update_skill", { id, itemId, version: 1, name: builtIn.name, body: "---\nname: design-sheet\ndescription: Our tokens\n---\nUse them", files: {} })
  assert.deepEqual(await call("search_skills", { id, query: "design system" }), [])
})

test("sharing a body-only MCP skill preserves the writer and private session", async () => {
  const { db, id } = await folderSpace()
  const thread = "t3-thread://v2/env/plain"
  const agent = { harness: "Codex", session: { thread } }
  const created = await client(db)("tools/call", { name: "create_skill", arguments: { id, name: "checkout", body: folder("one").body, agent } })
  const { id: itemId } = JSON.parse(created.content[0].text)
  const owner = await skillLibrary(db, "owner", id)
  await owner.run({ action: "share", itemId, email: "guest@example.org", role: "read" })
  const { history } = await owner.show(itemId, 1, true)
  assert.equal(history[0]?.byline, "Codex (owner@example.org)")
  assert.equal(history[0]?.agent?.session?.thread, thread)
  assert.doesNotMatch(JSON.stringify(await owner.show(itemId)), /t3-thread/)
})

test("MCP describes folder files as a path-to-text map", async () => {
  const { db } = await folderSpace()
  const { tools } = await client(db)("tools/list")
  for (const name of ["create_skill", "update_skill", "propose_skill"]) {
    const schema = tools.find((tool: { name: string }) => tool.name === name).inputSchema
    assert.equal(schema.properties.files.type, "object")
    assert.deepEqual(schema.properties.files.additionalProperties, { type: "string" })
    assert.equal(schema.required.includes("files"), name === "propose_skill")
  }
})

test("MCP reports duplicate folder names as a conflict", async () => {
  const { db, id } = await folderSpace()
  const rpc = client(db)
  const create = () => rpc("tools/call", { name: "create_skill", arguments: { id, ...folder("one") } })
  assert.equal((await create()).isError, false)
  const conflict = await create()
  assert.equal(conflict.isError, true)
  assert.match(conflict.content[0].text, /skill name .* already in use/i)
})

test("MCP updates shared skills only through proposals, even with a publish grant", async () => {
  const { db, id } = await folderSpace()
  await db.insert(user).values({ id: "guest", name: "guest", email: "guest@example.org", emailVerified: true })
  const guestSpace = await createWorkspace(db, "guest", "Guest")
  await setAgentAccess(db, "guest", guestSpace.id, "publish")
  const owner = await skillLibrary(db, "owner", id)
  const guest = await skillLibrary(db, "guest", guestSpace.id)
  const { itemId } = await owner.run({ action: "publish", ...folder("one") })
  await owner.run({ action: "share", itemId, email: "guest@example.org", role: "publish" })
  const invitation = (await guest.list()).invitations[0]!
  const { itemId: installed } = await guest.run({ action: "accept", invitationId: invitation.id, version: 1 })
  const rpc = client(db, "guest")
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args })
  const edit = { id: guestSpace.id, itemId: installed, version: 1, ...folder("two") }
  const { files, ...bodyEdit } = edit
  for (const args of [edit, bodyEdit]) {
    const rejected = await call("update_skill", args)
    assert.equal(rejected.isError, true)
    assert.match(rejected.content[0].text, /propose_skill/)
  }
  const base = await call("get_skill_proposal_base", { itemId: installed })
  assert.deepEqual(JSON.parse(base.content[0].text), { ...folder("one"), itemId: installed, version: 1 })
  assert.equal((await call("propose_skill", { ...folder("two"), itemId: installed, version: 1 })).isError, true)
  const agent = { harness: "Codex", session: { thread: "t3-thread://v2/env/guest" } }
  assert.equal((await call("propose_skill", { ...bodyEdit, files, agent })).isError, false)
  const original = await owner.show(itemId)
  assert.equal(original.latest, 1)
  assert.equal(original.history.length, 1)
  assert.equal(original.release.body, folder("one").body)
  assert.deepEqual(original.release.files, folder("one").files)
  assert.equal(original.proposals.length, 1)
  const proposal = original.proposals[0]!
  assert.equal(proposal.byline, "Codex (guest@example.org)")
  assert.doesNotMatch(JSON.stringify(await owner.show(itemId, 1, true)), /t3-thread/)
  await owner.run({ action: "propose", itemId, version: 1, ...folder("alternative") })
  const alternative = (await owner.show(itemId)).proposals.find(row => row.id !== proposal.id)!
  await owner.run({ action: "review", itemId, proposalId: proposal.id, approve: true })
  await owner.run({ action: "review", itemId, proposalId: alternative.id, approve: false })
  assert.deepEqual((await owner.show(itemId)).proposals, [])
  const rows = await db.select().from(schema.skillActivity).orderBy(schema.skillActivity.id)
  assert.deepEqual(rows.map(({ event }) => [event.action, event.principal.id]), [
    ["skill.created", "owner"], ["skill.proposed", "guest"], ["skill.proposed", "owner"], ["skill.approved", "owner"],
  ])
  assert.equal(rows[1]?.event.subject, proposal.id)
  const approval = rows[3]!
  assert.equal(approval.version, 2)
  assert.equal(approval.event.agent, undefined)
  const accepted = rows.find(({ event }) => event.action === "skill.proposed" && event.subject === approval.event.subject)
  assert.equal(accepted?.event.principal.id, "guest")
  const { events } = await skillLog(db, "owner", id)
  assert.deepEqual(events.map(event => [event.action, event.name, event.version]), [
    ["skill.approved", "checkout", 2], ["skill.proposed", "checkout", 1], ["skill.proposed", "checkout", 1], ["skill.created", "checkout", 1],
  ])
  assert.doesNotMatch(JSON.stringify(events), /t3-thread|principal/)
  await assert.rejects(skillLog(db, "guest", id), { status: 404 })
  const shared = await guest.show(installed, 2, true)
  assert.doesNotMatch(JSON.stringify(shared.history), /owner@example.org|t3-thread/)
  assert.equal(shared.from, "owner@example.org")
})

test("MCP rejects skill files the CLI publish would reject", async () => {
  const { db, id } = await folderSpace()
  const rpc = client(db)
  const create = async (files: Record<string, string>) =>
    (await rpc("tools/call", { name: "create_skill", arguments: { id, ...folder("one"), files } })).isError
  assert.equal(await create({ "../escape.md": "x" }), true)
  assert.equal(await create({ "/etc/passwd": "x" }), true)
  assert.equal(await create({ "references/a.md": "x".repeat(300 * 1024), "references/b.md": "x".repeat(300 * 1024) }), true)
  assert.equal(await create(Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`references/${i}.md`, "x"]))), true)
  assert.equal(await create({ "SKILL.md": "x" }), true)
  assert.equal(await create({ "references/a.md": "<!-- private -->" }), true)
  assert.equal((await rpc("tools/call", { name: "create_skill", arguments: { id, ...folder("one"), files: { "references/a.md": 1 } } })).isError, true)
  assert.equal(await create(folder("one").files), false)
  await setAgentAccess(db, "owner", id, "read")
  const { tools } = await rpc("tools/list")
  assert.ok(!tools.some((tool: { name: string }) => tool.name === "create_skill"))
  const second = await createWorkspace(db, "owner", "Work")
  await setAgentAccess(db, "owner", second.id, "publish")
  assert.equal((await rpc("tools/call", { name: "create_skill", arguments: { id, ...folder("one"), name: "other-skill", body: folder("one").body.replace("name: checkout", "name: other-skill") } })).isError, true)
})

test("an agent updates its own skill folder and checks the computers with Doctor, scoped to the chosen workspace", async () => {
  const db = testDb()
  for (const id of ["owner", "other"]) await db.insert(user).values({ id, name: id, email: `${id}@example.org`, emailVerified: true })
  const personal = await createWorkspace(db, "owner", "Personal")
  const team = await createWorkspace(db, "owner", "Team")
  const hidden = await createWorkspace(db, "owner", "Hidden")
  const foreign = await createWorkspace(db, "other", "Foreign")
  await setAgentAccess(db, "owner", personal.id, "publish")
  await setAgentAccess(db, "owner", team.id, "read")
  await setAgentAccess(db, "other", foreign.id, "publish")
  const teamSkill = await saveItem(db, "owner", team.id, { kind: "skill", name: "standup", body: "Team notes" })
  const hiddenSkill = await saveItem(db, "owner", hidden.id, { kind: "skill", name: "secret", body: "Hidden notes" })
  const foreignSkill = await saveItem(db, "other", foreign.id, { kind: "skill", name: "theirs", body: "Their notes" })
  const call = async (name: string, args: object, as = "owner") => {
    const response = await client(db, as)("tools/call", { name, arguments: args })
    return { error: response.isError, data: response.isError ? response.content[0].text : JSON.parse(response.content[0].text) }
  }

  // Choose the workspace: only the caller's enabled ones are listed, and a read without id is ambiguous.
  assert.deepEqual((await call("list_workspaces", {})).data, [
    { id: personal.id, name: "Personal", access: "publish" },
    { id: team.id, name: "Team", access: "read" },
  ])
  assert.match((await call("search_skills", {})).data, /list_workspaces/)

  const { id: itemId } = (await call("create_skill", { id: personal.id, ...folder("one") })).data
  const { token } = await pairComputer(db, "owner", personal.id, "Laptop")
  const machine = () => machineFromToken(db, `Bearer ${token}`)
  const sync = async () => (await deviceSync(db, await machine(), { since: -1, applied: -1, skillTargets: true, skillFiles: true })).items
  assert.deepEqual((await call("search_skills", { id: personal.id, query: "check" })).data,
    [{ id: itemId, kind: "skill", name: "checkout", version: 1, description: "Check orders" }])

  // Edit the folder from get_skill: change a reference, add one, drop the script, and pass the current version.
  const current = (await call("get_skill", { id: personal.id, itemId })).data
  assert.equal(current.version, 1)
  const files = { "references/test.md": "Test two", "references/new.md": "Added" }
  const edit = { id: personal.id, itemId, version: current.version, name: current.name, body: current.body.replace("one", "two"), files }
  assert.equal((await call("update_skill", edit)).data.version, 2)
  const updated = (await call("get_skill", { id: personal.id, itemId })).data
  assert.deepEqual({ version: updated.version, body: updated.body, files: updated.files }, { version: 2, body: edit.body, files })
  assert.deepEqual((await sync())?.find(item => item.id === itemId)?.files, files)

  // A stale version changes nothing and tells the agent to read again.
  const stale = await call("update_skill", { ...edit, body: current.body })
  assert.equal(stale.error, true)
  assert.match(stale.data, /Read the latest version/)
  assert.equal((await call("get_skill", { id: personal.id, itemId })).data.body, edit.body)

  // A name in use has no version to read.
  const taken = await call("create_skill", { id: personal.id, ...folder("one") })
  assert.equal(taken.error, true)
  assert.match(taken.data, /already in use/)
  assert.doesNotMatch(taken.data, /Read the latest version/)

  // Read-only, disabled and other users' workspaces stay out of reach.
  const teamEdit = { id: team.id, itemId: teamSkill.id, version: 1, name: "standup", body: "Changed" }
  assert.match((await call("update_skill", teamEdit)).data, /Nothing changed.*Read and publish/)
  assert.match((await call("update_skill", { ...teamEdit, id: personal.id })).data, /Skill unavailable/)
  assert.equal((await call("get_skill", { id: team.id, itemId: teamSkill.id })).data.body, "Team notes")
  for (const [id, item] of [[hidden.id, hiddenSkill.id], [foreign.id, foreignSkill.id], [personal.id, teamSkill.id]])
    assert.equal((await call("get_skill", { id, itemId: item })).error, true)
  assert.equal((await call("get_skill", { id: personal.id, itemId }, "other")).error, true)
  assert.equal((await call("update_skill", { ...edit, version: 2 }, "other")).error, true)
  assert.equal((await call("get_doctor", { id: personal.id }, "other")).error, true)
  assert.equal((await call("get_skill", { id: personal.id, itemId })).data.version, 2)

  // Doctor confirms the computer ran the requested check.
  const run = (await call("run_doctor", { id: personal.id })).data
  assert.equal(run.computers, 1)
  assert.equal((await call("run_doctor", { id: team.id })).error, true)
  const pending = (await call("get_doctor", { id: personal.id })).data.computers[0].doctor
  assert.equal(pending.id, run.id)
  assert.equal(pending.result, undefined)
  const setup = { skills: { claude: { everyplace: 1, elsewhere: 0 } }, routing: { claude: "default" as const, codex: "default" as const } }
  await deviceSync(db, await machine(), { applied: 0, since: 0, setup, doctor: { id: run.id, changed: 0 } })
  const report = (await call("get_doctor", { id: personal.id })).data
  assert.equal(report.computers[0].doctor.id, run.id)
  assert.equal(report.computers[0].doctor.result.changed, 0)
  assert.deepEqual(report.computers[0].setup, setup)
})

test("MCP image changes require publish access to the matching workspace and preserve names", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const other = await createWorkspace(db, "owner", "Second")
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const rpc = client(db)
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args })
  await setAgentAccess(db, "owner", other.id, "publish")
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await call("set_workspace_logo", { id, logo })).isError, true)
  assert.equal((await call("set_computer_icon", { id, machineId, icon: "server" })).isError, true)
  assert.equal((await call("set_computer_icon", { id: other.id, machineId, icon: "server" })).isError, true)
  await setAgentAccess(db, "owner", id, "publish")
  assert.equal((await call("set_workspace_logo", { id, logo })).isError, false)
  assert.equal((await call("set_computer_icon", { id, machineId, icon: logo })).isError, false)
  assert.equal((await call("set_computer_icon", { id, machineId, icon: "https://example.org/x.png" })).isError, true)
  const machine = (await getWorkspace(db, "owner", id)).machines[0]!
  assert.equal(machine.name, "Laptop")
  assert.equal(machine.icon, logo)
  const first = (await listWorkspaces(db, "owner", true)).find(w => w.id === id)!
  assert.equal(first.name, "First")
  assert.equal(first.logo, logo)
  assert.doesNotMatch(JSON.stringify(await call("list_computers", { id })), /base64/)
})

test("only product admins can discover and invoke the aggregate query", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, true)
  const name = "get_limitations"
  const listed = async (rpc: ReturnType<typeof client>) => (await rpc("tools/list")).tools.find((t: { name: string }) => t.name === name)
  const admin = client(db, "operator", "other, operator ")
  assert.deepEqual(Object.keys((await listed(admin)).inputSchema.properties), ["days", "page"])
  const read = (args = {}) => admin("tools/call", { name, arguments: args })
  assert.deepEqual(JSON.parse((await read()).content[0].text).rows, [])
  for (const fields of [{ id }, { includeDetails: true }, { server: "drop" }, { days: 31 }])
    assert.equal((await read(fields)).isError, true)
  for (const rpc of [client(db), client(db, "owner", "owner2"), client(db, "operator")]) {
    assert.equal(await listed(rpc), undefined)
    await assert.rejects(rpc("tools/call", { name, arguments: {} }), /Unknown tool/)
  }
})

test("limitation reports are private writes and revoking either grant blocks them", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "First")
  const second = await createWorkspace(db, "owner", "Second")
  const other = await createWorkspace(db, "other", "Other")
  const rpc = client(db)
  const call = (name: string, args = {}) => rpc("tools/call", { name, arguments: args })
  const instructions = async () => (await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } })).instructions
  const report = { feedback_type: "missing_capability", tool_name: "drop.publish", summary: "Preview a note", details: "Checked manually", task_completed: true }
  const send = (args = {}) => call("report_limitation", { ...report, ...args })
  const listed = async () => (await rpc("tools/list")).tools.find((t: { name: string }) => t.name === "report_limitation")
  await setAgentAccess(db, "owner", id, "publish")
  assert.equal(await listed(), undefined)
  assert.doesNotMatch(await instructions(), /report_limitation/)
  await setAgentUsageAccess(db, "owner", id, true)
  assert.match(await instructions(), /report_limitation.*once per MCP issue.*workaround.*secrets.*continue/i)
  const tool = await listed()
  assert.deepEqual(JSON.parse((await call("list_workspaces")).content[0].text), [{ id, name: "First", access: "publish" }])
  assert.equal(tool.annotations.readOnlyHint, false)
  assert.equal(tool.inputSchema.additionalProperties, false)
  assert.deepEqual(tool.inputSchema.required.sort(), ["feedback_type", "id", "summary"])
  assert.equal(tool.inputSchema.properties.summary.maxLength, 2048)
  for (const invalid of [{}, { id, summary: "  " }, { id, extra: true }, { id, contributed: true }, { id, task_completed: 1 }, { id, details: "account_id=secret12345" }]) {
    const reply = await send(invalid)
    assert.equal(reply.isError, true)
    assert.doesNotMatch(JSON.stringify(reply), /secret12345|Preview a note/)
  }
  const saved = await send({ id })
  assert.equal(saved.isError, false)
  assert.doesNotMatch(JSON.stringify(saved), /Preview a note|Checked manually/)
  const summary = await workspaceLimitations(db, "owner", { id })
  assert.doesNotMatch(JSON.stringify(summary), /Preview a note|Checked manually/)
  assert.equal(summary.rows[0].reports, 1)
  assert.equal(summary.rows[0].completed, 1)
  assert.equal(summary.coverage.reportingMachines, 0)
  assert.match(JSON.stringify(await workspaceLimitations(db, "owner", { id, includeDetails: true })), /Checked manually/)
  await setAgentAccess(db, "other", other.id, "publish")
  await setAgentUsageAccess(db, "other", other.id, true)
  await setAgentAccess(db, "owner", second.id, "publish")
  await setAgentUsageAccess(db, "owner", second.id, true)
  assert.equal((await send({ id: other.id })).isError, true)
  await assert.rejects(workspaceLimitations(db, "owner", { id: other.id, includeDetails: true }), { status: 404 })
  assert.deepEqual((await workspaceLimitations(db, "owner", { id: second.id, includeDetails: true })).rows, [])
  await setAgentAccess(db, "owner", id, "read")
  assert.equal((await send({ id })).isError, true)
  await setAgentAccess(db, "owner", id, "publish")
  await setAgentUsageAccess(db, "owner", id, false)
  assert.equal((await send({ id })).isError, true)
  await setAgentAccess(db, "owner", second.id, "off")
  assert.equal(await listed(), undefined)
  assert.doesNotMatch(await instructions(), /report_limitation/)
})

test("fleet limitations need workspace usage access on discovery and on every page", async () => {
  const db = testDb()
  const { id } = await createWorkspace(db, "owner", "Personal")
  const work = await createWorkspace(db, "owner", "Work")
  const other = await createWorkspace(db, "other", "Other")
  const rpc = client(db)
  const name = "get_my_limitations"
  const listed = async () => (await rpc("tools/list")).tools.find((t: { name: string }) => t.name === name)
  const call = (args = {}) => rpc("tools/call", { name, arguments: args })
  await setAgentAccess(db, "owner", id, "read")
  assert.equal(await listed(), undefined)
  await assert.rejects(call({ id }), /Unknown tool/)
  await setAgentUsageAccess(db, "owner", id, true)
  assert.equal((await listed()).annotations.readOnlyHint, true)
  const { machineId } = await pairComputer(db, "owner", id, "Laptop")
  const updatedAt = Date.now()
  const rows = Array.from({ length: 21 }, (_, i) => ({
    server: "docs", tool: "read_" + i, feedback_type: "issue" as const, reports: i + 1, completed: i, blocked: 0,
  }))
  await saveLimitationsFromToken(db, byId(machineId), { day: new Date(updatedAt).toISOString().slice(0, 10), updatedAt, limitations: { version: 1, rows } })
  const first = JSON.parse((await call()).content[0].text)
  assert.equal(first.id, id)
  assert.equal(first.nextPage, 2)
  assert.equal(first.rows.length, 20)
  assert.equal(JSON.parse((await call({ id, page: first.nextPage })).content[0].text).rows.length, 1)
  const filtered = await call({ id, machineId, server: "docs", tool: "read_1", impact: "completed", minReports: 2, days: 7 })
  assert.equal(JSON.parse(filtered.content[0].text).rows[0].reports, 2)
  await setAgentAccess(db, "owner", work.id, "read")
  await setAgentAccess(db, "other", other.id, "read")
  await setAgentUsageAccess(db, "other", other.id, true)
  for (const args of [{}, { page: 2 }, { id: work.id }, { id: other.id }, { id, includeDetails: true }, { id, minReports: 0 }, { id, impact: "all" }])
    assert.equal((await call(args)).isError, true)
  await setAgentUsageAccess(db, "owner", work.id, true)
  await setAgentUsageAccess(db, "owner", id, false)
  assert.equal((await call({ id, page: first.nextPage })).isError, true)
  await setAgentAccess(db, "owner", work.id, "off")
  assert.equal(await listed(), undefined)
  await assert.rejects(call({ id }), /Unknown tool/)
})

test("each committed skill write has its own caller and a private session", async () => {
  const { db, id } = await folderSpace()
  const rpc = client(db)
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: { id, ...args } })
  const thread = "t3-thread://v2/env/mcp%3Afirst"
  const agent = { harness: "Codex", model: "example", session: { harness: "T3 Code", thread } }
  const created = await call("create_skill", { ...folder("one"), agent })
  const { id: itemId } = JSON.parse(created.content[0].text)
  const edit = { itemId, version: 1, ...folder("two") }
  assert.equal((await call("update_skill", { ...edit, agent: { principal: "spoof" } })).isError, true)
  for (const invalid of ["https://example.com/secret", "t3-thread://v2/env/%", "t3-thread://v2/env/%ff", "t3-thread://v2/env/%0A"]) {
    assert.equal((await call("update_skill", { ...edit, agent: { ...agent, session: { thread: invalid } } })).isError, true)
  }
  assert.equal((await call("update_skill", edit)).isError, false)
  assert.equal((await call("update_skill", edit)).isError, true)
  const library = await skillLibrary(db, "owner", id)
  const detail = await library.show(itemId)
  assert.equal(detail.history.length, 2)
  assert.equal(detail.history[1]?.byline, "Codex (owner@example.org)")
  assert.equal(detail.history[0]?.byline, "test (owner@example.org)")
  assert.doesNotMatch(JSON.stringify(detail), /t3-thread/)
  assert.doesNotMatch(JSON.stringify(await call("get_skill", { itemId })), /t3-thread/)
  assert.doesNotMatch(JSON.stringify(await getWorkspace(db, "owner", id)), /t3-thread/)
  assert.equal((await library.show(itemId, 1, true)).history[1]?.agent?.session?.thread, thread)
  const rows = await db.select().from(schema.skillActivity).orderBy(schema.skillActivity.id)
  assert.deepEqual(rows.map(row => row.version), [1, 2])
  assert.deepEqual(rows[0]?.event, { principal: { id: "owner" }, subject: itemId, action: "skill.created",
    at: detail.history[1]?.createdAt, client: "test", agent })
  assert.deepEqual(rows[1]?.event.agent, {})
})

test("MCP read tools with explicit id skip workspace listing and return exact 404 messages", async () => {
  const queries: string[] = []
  const db = testDb({ logQuery(sql) { queries.push(sql) } })
  const { id } = await createWorkspace(db, "owner", "Personal")
  const disabled = await createWorkspace(db, "owner", "Hidden")
  await setAgentAccess(db, "owner", id, "read")
  await setAgentUsageAccess(db, "owner", id, true)
  const rpc = client(db)
  const call = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args })

  for (const name of ["get_doctor", "list_history", "get_actions", "get_usage", "get_workflows", "get_tool_friction", "get_my_limitations"]) {
    queries.length = 0
    const res = await call(name, { id })
    assert.notEqual(res.isError, true, `${name} failed: ${res.content[0]?.text}`)
    assert.equal(queries.some(sql => sql.includes('"workspaces"."name"') && sql.includes('"workspaces"."agent_access"')), false, `${name} should not run loadWorkspaces() when id is given`)
  }

  for (const name of ["get_doctor", "list_history"]) {
    const denied = await call(name, { id: disabled.id })
    assert.deepEqual([denied.isError, denied.content[0]?.text], [true, "Profile unavailable."])
  }
  for (const name of ["get_actions", "get_usage", "get_workflows", "get_tool_friction", "get_my_limitations"]) {
    const denied = await call(name, { id: disabled.id })
    assert.deepEqual([denied.isError, denied.content[0]?.text], [true, "Usage unavailable. Check list_workspaces and ask the owner to enable usage access on the Usage page."])
  }
})
