import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

// Input schemas and annotations of ViteHub Console's MCP tools at vite-hub/vitehub 83bc3de087
// (packages/internal/src/console-operations, packages/console/server/mcp/tools).
// Strict objects so a renamed or misspelled field in the skill fails here.
const team = v.pipe(v.string(), v.minLength(1))
const Inputs: Record<string, v.GenericSchema> = {
  list_teams: v.strictObject({}),
  whoami: v.strictObject({ team }),
  list_apps: v.strictObject({ team }),
  list_operations: v.strictObject({ id: v.string(), team }),
  read_operation: v.strictObject({ team, id: v.string(), operation: v.string(), input: v.optional(v.record(v.string(), v.unknown())) }),
}
const read = { readOnlyHint: true, destructiveHint: false }
const write = { readOnlyHint: false, destructiveHint: false }
const destructive = { readOnlyHint: false, destructiveHint: true }
const ANNOTATIONS = {
  whoami: read, list_teams: read, list_apps: read, check_app: read, list_operations: read, read_operation: read,
  run_operation: write, link_app: write, rename_app: write, set_app_env: write,
  run_destructive_operation: destructive, unlink_app: destructive, delete_team: destructive, move_app: destructive,
}
const READS = ["whoami", "list_teams", "list_apps", "list_operations", "read_operation"].map(name => "vitehub." + name)

const skill = readFileSync("plugins/everyplace/skills/vitehub-console-reads/SKILL.md", "utf8")
const blocks = (tag: string) => [...skill.matchAll(new RegExp("```" + tag + "\\n([\\s\\S]*?)```", "g"))].map(match => match[1]!)
const examplesOf = blocks("json call").map(text => JSON.parse(text) as { path: string, input: Record<string, unknown> })
const batches = blocks("json execute").map(text => JSON.parse(text) as { calls: typeof examplesOf })
const [gatewayCommand] = blocks("sh gateway")
const allowed = [...gatewayCommand!.matchAll(/--allow (\S+)/g)].map(match => match[1]!)

type Profile = {
  user: { id: string, email: string }
  teams: { id: string, slug: string, name: string, default: boolean }[]
  apps: Record<string, { id: string, teamId: string, url: string, label: string | null, keyVariable: string | null }[]>
}
const alice: Profile = {
  user: { id: "user_alice", email: "alice@example.org" },
  teams: [
    { id: "team_acme", slug: "acme", name: "Acme", default: false },
    { id: "team_beta", slug: "beta", name: "Beta", default: true },
  ],
  apps: {
    team_acme: [{ id: "app_1", teamId: "team_acme", url: "https://acme.example", label: "Acme", keyVariable: "VITEHUB_CONSOLE_KEY_ACME" }],
    team_beta: [{ id: "app_9", teamId: "team_beta", url: "https://beta.example", label: null, keyVariable: null }],
  },
}
const bob: Profile = {
  user: { id: "user_bob", email: "bob@example.org" },
  teams: [{ id: "team_other", slug: "other", name: "Other", default: true }],
  apps: { team_other: [{ id: "app_5", teamId: "team_other", url: "https://other.example", label: null, keyVariable: null }] },
}

// A Codex app-server that serves one signed-in `vitehub` connection and answers like the Console:
// a missing team falls back to the default team, a foreign team is not found, and read_operation refuses writes.
function profile(t: TestContext, data: Profile) {
  const home = mkdtempSync(join(tmpdir(), "vitehub-reads-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const assert = require("node:assert/strict")
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(home)})
const data = ${JSON.stringify(data)}
const annotations = ${JSON.stringify(ANNOTATIONS)}
const operations = [
  { name: "kv.list", kind: "read", description: "List keys", input: { type: "object" } },
  { name: "kv.set", kind: "write", description: "Set a key", input: { type: "object" } },
  { name: "kv.clear", kind: "destructive", description: "Remove every key", input: { type: "object" } },
]
const tools = Object.fromEntries(Object.entries(annotations).map(([name, hints]) =>
  [name, { name, description: "Console " + name, inputSchema: { type: "object" }, annotations: hints }]))
const fail = text => ({ content: [{ type: "text", text }], isError: true })
const answer = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value })
function handle(tool, input) {
  if (tool === "list_teams") return answer({ teams: data.teams })
  const team = input.team === undefined ? data.teams.find(t => t.default) : data.teams.find(t => t.id === input.team || t.slug === input.team)
  if (!team) return fail("CONSOLE_TEAM_NOT_FOUND: No team found.")
  if (tool === "whoami") return answer({ user: data.user, team: { id: team.id, name: team.name }, roles: ["owner"], projectIds: null })
  const apps = data.apps[team.id] ?? []
  if (tool === "list_apps") return answer({ apps, team: { id: team.id, name: team.name, role: "owner" } })
  if (!apps.some(app => app.id === input.id)) return fail("CONSOLE_PROJECT_NOT_FOUND: No app found.")
  if (tool === "list_operations") return answer({ id: input.id, operations })
  const operation = operations.find(o => o.name === input.operation)
  if (tool === "read_operation") {
    if (operation?.kind !== "read") return fail(input.operation + " changes data, and read_operation runs only reads and dry runs.")
    return answer({ keys: ["settings:theme"] })
  }
  fs.appendFileSync("writes", tool + "\\n")
  return answer({ ok: true })
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [{ name: "vitehub", runtimeStatus: "connected", authStatus: "oAuth",
    httpOrigin: "https://console.vitehub.dev", environmentId: "local", tools }] }
  else if (method === "mcpServer/tool/call") {
    assert.equal(params.server, "vitehub")
    fs.appendFileSync("calls", JSON.stringify({ tool: params.tool, input: params.arguments }) + "\\n")
    result = handle(params.tool, params.arguments)
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const lines = (file: string) => existsSync(join(home, file)) ? readFileSync(join(home, file), "utf8").trim().split("\n") : []
  const gateway = async (requests: object[], allow = allowed) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    const flags = ["--codex-home", home, ...allow.flatMap(path => ["--allow", path])]
    assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: "/wrong" }, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line).result)
  }
  return {
    gateway,
    calls: () => lines("calls").map(line => JSON.parse(line) as { tool: string, input: Record<string, unknown> }),
    writes: () => lines("writes"),
  }
}
const tool = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const parsed = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text)

test("the skill's examples match the Console tool inputs and always name the team", () => {
  assert.deepEqual(allowed, READS)
  assert.doesNotMatch(skill, /--allow vitehub\.(run_operation|run_destructive_operation|link_app|unlink_app|check_app)/)
  const examples = [...examplesOf, ...batches.flatMap(batch => batch.calls)]
  assert.ok(examples.length >= 6)
  for (const { path, input } of examples) {
    assert.ok(allowed.includes(path), path)
    const name = path.slice("vitehub.".length)
    v.parse(Inputs[name]!, input)
    if (name !== "list_teams") assert.equal(input.team, "acme", path)
  }
  for (const missing of [{}, { team: "" }]) assert.equal(v.safeParse(Inputs.list_apps!, missing).success, false)
})

test("the skill's examples run through the gateway against the chosen team only", async t => {
  const { gateway, calls, writes } = profile(t, alice)
  const results = await gateway([...examplesOf.map(call => tool("call", call)), ...batches.map(batch => tool("execute", batch))])
  for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result))
  const [teams, whoami, apps, operations, keys] = results.map(parsed)
  assert.deepEqual(teams.teams.map((team: { slug: string }) => team.slug), ["acme", "beta"])
  assert.equal(whoami.team.id, "team_acme")
  assert.deepEqual(apps.apps.map((app: { teamId: string }) => app.teamId), ["team_acme"])
  assert.deepEqual(operations.operations.map((op: { name: string }) => op.name), ["kv.list", "kv.set", "kv.clear"])
  assert.deepEqual(keys, { keys: ["settings:theme"] })
  assert.ok(calls().every(({ tool, input }) => tool === "list_teams" || input.team === "acme"))
  assert.deepEqual(writes(), [])
})

test("without team the Console reads the last opened team, which is why the skill always passes it", async t => {
  const { gateway } = profile(t, alice)
  const [unscoped, scoped] = await gateway([
    tool("call", { path: "vitehub.list_apps", input: {} }),
    tool("call", { path: "vitehub.list_apps", input: { team: "acme" } }),
  ])
  assert.equal(parsed(unscoped).team.id, "team_beta")
  assert.equal(parsed(scoped).team.id, "team_acme")
})

test("write and destructive Console tools stay out of the gateway even when allowed", async t => {
  const { gateway, calls, writes } = profile(t, alice)
  const extra = ["run_operation", "run_destructive_operation", "link_app", "unlink_app", "delete_team", "move_app"].map(name => "vitehub." + name)
  const input = { team: "acme", id: "app_1", operation: "kv.clear", confirm: true }
  const [search, ...refused] = await gateway([
    tool("search", {}),
    ...extra.map(path => tool("call", { path, input })),
    tool("execute", { calls: [{ path: "vitehub.list_apps", input: { team: "acme" } }, { path: "vitehub.run_destructive_operation", input }] }),
  ], [...allowed, ...extra])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS)
  for (const result of refused) assert.deepEqual(result, { isError: true, content: [{ type: "text", text: "Tool unavailable. Search this profile for allowed reads." }] })
  assert.deepEqual(calls(), [])
  assert.deepEqual(writes(), [])
})

test("read_operation stops at a write or destructive operation without running later reads", async t => {
  const { gateway, calls, writes } = profile(t, alice)
  const operation = (name: string) => ({ path: "vitehub.read_operation", input: { team: "acme", id: "app_1", operation: name, input: {} } })
  const results = await gateway([
    tool("call", operation("kv.set")),
    tool("execute", { calls: [operation("kv.clear"), { path: "vitehub.list_apps", input: { team: "acme" } }] }),
  ])
  assert.deepEqual(results.map(result => result.content[0].text), [
    "Read 1 failed. No further calls were made.",
    "Read 1 failed. No further calls were made.",
  ])
  assert.deepEqual(calls().map(call => call.input.operation), ["kv.set", "kv.clear"])
  assert.deepEqual(writes(), [])
})

test("a profile reads only its own account's teams and apps", async t => {
  const a = profile(t, alice)
  const b = profile(t, bob)
  const foreign = [
    tool("call", { path: "vitehub.list_apps", input: { team: "acme" } }),
    tool("call", { path: "vitehub.list_operations", input: { team: "other", id: "app_1" } }),
    tool("call", { path: "vitehub.read_operation", input: { team: "acme", id: "app_5", operation: "kv.list" } }),
  ]
  for (const result of await b.gateway(foreign)) assert.equal(result.isError, true)
  const [own] = await b.gateway([tool("call", { path: "vitehub.whoami", input: { team: "other" } })])
  assert.equal(parsed(own).user.id, "user_bob")
  assert.deepEqual(a.calls(), [])
  assert.deepEqual(b.writes(), [])
})
