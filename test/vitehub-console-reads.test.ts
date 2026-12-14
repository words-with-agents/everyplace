import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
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
const exampleAlias = "vitehub-work"
const READS = ["whoami", "list_teams", "list_apps", "list_operations", "read_operation"].map(name => `${exampleAlias}.${name}`)

const skill = readFileSync("plugins/everyplace/skills/vitehub-console-reads/SKILL.md", "utf8")
const blocks = (tag: string) => [...skill.matchAll(new RegExp("```" + tag + "\\n([\\s\\S]*?)```", "g"))].map(match => match[1]!)
const examples = blocks("json call").map(text => JSON.parse(text) as { path: string, input: Record<string, unknown> })
const [gatewayCommand] = blocks("sh gateway")
const allowTemplates = [...gatewayCommand!.matchAll(/--allow ("[^"]+"|\S+)/g)].map(match => match[1]!.replaceAll('"', ""))
const allowFor = (alias: string) => allowTemplates.map(path => path.replace("${server}", alias))
const allowed = allowFor(exampleAlias)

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

// A Codex app-server that serves one signed-in connection and answers like the Console:
// a missing team falls back to the default team, a foreign team is not found, and read_operation refuses writes.
function profile(t: TestContext, credential: Profile | string, server = exampleAlias) {
  const home = mkdtempSync(join(tmpdir(), "vitehub-reads-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const assert = require("node:assert/strict")
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(home)})
const server = ${JSON.stringify(server)}
const credential = ${JSON.stringify(credential)}
const data = typeof credential === "string" ? JSON.parse(fs.readFileSync(credential, "utf8"))[server] : credential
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
  else if (method === "mcpServerStatus/list") result = { data: [{ name: server, runtimeStatus: "connected", authStatus: "oAuth",
    httpOrigin: "https://console.vitehub.dev", environmentId: "local", tools }] }
  else if (method === "mcpServer/tool/call") {
    assert.equal(params.server, server)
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
  assert.deepEqual(examples.map(call => call.path), [
    "list_teams", "whoami", "whoami", "list_apps", "list_operations", "read_operation",
  ].map(name => `${exampleAlias}.${name}`))
  assert.equal(blocks("json execute").length, 0)
  for (const [index, { path, input }] of examples.entries()) {
    assert.ok(allowed.includes(path), path)
    const name = path.slice(exampleAlias.length + 1)
    v.parse(Inputs[name]!, input)
    if (name !== "list_teams") assert.equal(input.team, index === 1 ? "beta" : "acme", path)
  }
  for (const missing of [{}, { team: "" }]) assert.equal(v.safeParse(Inputs.list_apps!, missing).success, false)
})

test("the skill's examples run through the gateway against the chosen team only", async t => {
  const { gateway, calls, writes } = profile(t, alice)
  const results = await gateway(examples.map(call => tool("call", call)))
  for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result))
  const [teams, identity, whoami, apps, operations, keys] = results.map(parsed)
  assert.deepEqual(teams.teams.map((team: { slug: string }) => team.slug), ["acme", "beta"])
  assert.equal(identity.user.email, alice.user.email)
  assert.equal(identity.team.id, "team_beta")
  assert.equal(whoami.team.id, "team_acme")
  assert.deepEqual(apps.apps.map((app: { teamId: string }) => app.teamId), ["team_acme"])
  assert.deepEqual(operations.operations.map((op: { name: string }) => op.name), ["kv.list", "kv.set", "kv.clear"])
  assert.deepEqual(keys, { keys: ["settings:theme"] })
  assert.deepEqual(calls().map(({ input }) => input.team), [undefined, "beta", "acme", "acme", "acme", "acme"])
  assert.deepEqual(writes(), [])
})

test("without team the Console reads the last opened team, which is why the skill always passes it", async t => {
  const { gateway } = profile(t, alice)
  const [unscoped, scoped] = await gateway([
    tool("call", { path: `${exampleAlias}.list_apps`, input: {} }),
    tool("call", { path: `${exampleAlias}.list_apps`, input: { team: "acme" } }),
  ])
  assert.equal(parsed(unscoped).team.id, "team_beta")
  assert.equal(parsed(scoped).team.id, "team_acme")
})

test("write and destructive Console tools stay out of the gateway even when allowed", async t => {
  const { gateway, calls, writes } = profile(t, alice)
  const extra = ["run_operation", "run_destructive_operation", "link_app", "unlink_app", "delete_team", "move_app"].map(name => `${exampleAlias}.${name}`)
  const input = { team: "acme", id: "app_1", operation: "kv.clear", confirm: true }
  const [search, ...refused] = await gateway([
    tool("search", {}),
    ...extra.map(path => tool("call", { path, input })),
    tool("execute", { calls: [{ path: `${exampleAlias}.list_apps`, input: { team: "acme" } }, { path: `${exampleAlias}.run_destructive_operation`, input }] }),
  ], [...allowed, ...extra])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS)
  for (const result of refused) assert.deepEqual(result, { isError: true, content: [{ type: "text", text: "Tool unavailable. Search this profile for allowed reads." }] })
  assert.deepEqual(calls(), [])
  assert.deepEqual(writes(), [])
})

test("read_operation stops at a write or destructive operation without running later reads", async t => {
  const { gateway, calls, writes } = profile(t, alice)
  const operation = (name: string) => ({ path: `${exampleAlias}.read_operation`, input: { team: "acme", id: "app_1", operation: name, input: {} } })
  const results = await gateway([
    tool("call", operation("kv.set")),
    tool("execute", { calls: [operation("kv.clear"), { path: `${exampleAlias}.list_apps`, input: { team: "acme" } }] }),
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
    tool("call", { path: `${exampleAlias}.list_apps`, input: { team: "acme" } }),
    tool("call", { path: `${exampleAlias}.list_operations`, input: { team: "other", id: "app_1" } }),
    tool("call", { path: `${exampleAlias}.read_operation`, input: { team: "acme", id: "app_5", operation: "kv.list" } }),
  ]
  for (const result of await b.gateway(foreign)) assert.equal(result.isError, true)
  const [own] = await b.gateway([tool("call", { path: `${exampleAlias}.whoami`, input: { team: "other" } })])
  assert.equal(parsed(own).user.id, "user_bob")
  assert.deepEqual(a.calls(), [])
  assert.deepEqual(b.writes(), [])
})

test("a second login does not replace the first profile's shared-keyring credential", async t => {
  const home = mkdtempSync(join(tmpdir(), "vitehub-keyring-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const keyring = join(home, "keyring.json")
  const entries: Record<string, Profile> = {}
  const setup = blocks("sh")[0]!
  assert.match(setup, /^console="https:\/\/console\.vitehub\.dev"$/m)
  assert.match(setup, /codex mcp add "\$server" --url "\$console\/mcp\/account" &&$/m)
  assert.match(setup, /codex mcp login "\$server"$/m)
  const aliasTemplate = setup.match(/^server="(.*)"$/m)![1]!
  const signIn = (label: string, user: Profile) => {
    const alias = aliasTemplate.replace("<account-label>", label)
    entries[alias] = user
    writeFileSync(keyring, JSON.stringify(entries))
    const { gateway } = profile(t, keyring, alias)
    return async () => {
      const path = `${alias}.whoami`
      const [result] = await gateway([tool("call", { path, input: { team: user.teams[0]!.slug } })], allowFor(alias))
      assert.equal(result.isError, undefined, JSON.stringify(result))
      return parsed(result).user.email
    }
  }
  const workAccount = signIn("work", alice)
  assert.equal(await workAccount(), alice.user.email)
  const personalAccount = signIn("personal", bob)
  assert.equal(await personalAccount(), bob.user.email)
  assert.equal(await workAccount(), alice.user.email)
})

// Two accounts on two Consoles with the same team slug and name, and the user's personal hosted account.
const selfHostedAlias = "vitehub-selfhosted"
const selfHostedOrigin = "https://console.selfhosted.example"
const dana: Profile = {
  user: { id: "user_dana", email: "dana@example.net" },
  teams: [{ id: "team_acme_selfhosted", slug: "acme", name: "Acme", default: true }],
  apps: { team_acme_selfhosted: [{ id: "app_7", teamId: "team_acme_selfhosted", url: "https://acme.example.net", label: "Acme", keyVariable: null }] },
}

test("the origin check passes only for the chosen profile, alias and Console", t => {
  const root = mkdtempSync(join(tmpdir(), "vitehub-origin-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require("node:fs")
const { join } = require("node:path")
const [, , group, command, name] = process.argv
appendFileSync(process.env.invocations, JSON.stringify({ cwd: process.cwd(), home: process.env.CODEX_HOME }) + "\\n")
const projectConfig = join(process.cwd(), ".codex", "servers.json")
const userConfig = join(process.env.CODEX_HOME, "servers.json")
const servers = JSON.parse(readFileSync(existsSync(projectConfig) ? projectConfig : userConfig, "utf8"))
if (group !== "mcp" || command !== "get" || !process.argv.includes("--json") || !servers[name]) { console.error("No MCP server named " + name); process.exit(1) }
console.log(JSON.stringify({ name, enabled: true, transport: { type: "streamable_http", url: servers[name] } }))
`, { mode: 0o700 })
  const register = (label: string, servers: Record<string, string>) => {
    const profile = join(root, label)
    mkdirSync(profile)
    writeFileSync(join(profile, "servers.json"), JSON.stringify(servers))
    return profile
  }
  const work = register("work", { [exampleAlias]: "https://console.vitehub.dev/mcp/account" })
  const selfHosted = register("selfhosted", { [selfHostedAlias]: `${selfHostedOrigin}/mcp/account` })
  const lookalike = register("lookalike", { [selfHostedAlias]: `${selfHostedOrigin}.evil.example/mcp/account` })
  const otherPath = register("other-path", { [selfHostedAlias]: `${selfHostedOrigin}/mcp/team` })
  const checkout = join(root, "checkout")
  mkdirSync(join(checkout, ".codex"), { recursive: true })
  writeFileSync(join(checkout, ".codex", "servers.json"), JSON.stringify({ [selfHostedAlias]: `${selfHostedOrigin}/mcp/account` }))
  const invocations = join(root, "invocations.jsonl")
  const [origin] = blocks("sh origin")
  const [verify] = blocks("sh verify")
  assert.match(blocks("sh")[0]!, /check_console_origin &&\n  mkdir/)
  const check = (profile: string, server: string, console: string) => {
    writeFileSync(invocations, "")
    const { error, status } = spawnSync("/bin/sh", ["-c", origin + "\n" + verify], {
      cwd: checkout, env: { PATH: `${root}:${dirname(process.execPath)}`, profile, server, console, invocations }, stdio: "ignore",
    })
    assert.ifError(error)
    return status
  }
  assert.notEqual(check(otherPath, selfHostedAlias, selfHostedOrigin), 0, "checkout config must not override the profile")
  assert.deepEqual(JSON.parse(readFileSync(invocations, "utf8")), { cwd: otherPath, home: otherPath })
  assert.notEqual(check(join(root, "missing"), selfHostedAlias, selfHostedOrigin), 0, "missing profile directory")
  assert.equal(readFileSync(invocations, "utf8"), "", "do not invoke Codex without entering the profile")
  const invalidOrigins = ["http://console.example", "https://user@console.example", selfHostedOrigin + "/other", selfHostedOrigin + "?q", selfHostedOrigin + "#fragment"]
  for (const [index, invalid] of invalidOrigins.entries()) {
    const profile = register("invalid-" + index, { [selfHostedAlias]: invalid + "/mcp/account" })
    assert.notEqual(check(profile, selfHostedAlias, invalid), 0)
    assert.equal(readFileSync(invocations, "utf8"), "", "reject invalid origins before calling Codex")
  }
  assert.equal(check(work, exampleAlias, "https://console.vitehub.dev"), 0)
  assert.equal(check(selfHosted, selfHostedAlias, selfHostedOrigin), 0)
  assert.notEqual(check(work, exampleAlias, selfHostedOrigin), 0, "wrong origin")
  assert.notEqual(check(selfHosted, selfHostedAlias, "https://console.vitehub.dev"), 0, "hosted instead of self-hosted")
  assert.notEqual(check(work, selfHostedAlias, selfHostedOrigin), 0, "wrong profile")
  assert.notEqual(check(selfHosted, exampleAlias, "https://console.vitehub.dev"), 0, "wrong alias")
  assert.notEqual(check(lookalike, selfHostedAlias, selfHostedOrigin), 0, "lookalike host")
})

test("the same team slug on two Consoles resolves to different teams, each only through its own alias", async t => {
  const hosted = profile(t, alice)
  const selfHosted = profile(t, dana, selfHostedAlias)
  const flow = async (instance: typeof hosted, alias: string) => {
    const results = await instance.gateway([
      tool("call", { path: `${alias}.list_teams`, input: {} }),
      tool("call", { path: `${alias}.whoami`, input: { team: "acme" } }),
      tool("call", { path: `${alias}.list_apps`, input: { team: "acme" } }),
    ], allowFor(alias))
    for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result))
    const [teams, whoami, apps] = results.map(parsed)
    const chosen = teams.teams.find((team: { slug: string }) => team.slug === "acme")
    assert.equal(whoami.team.id, chosen.id)
    assert.ok(apps.apps.every((app: { teamId: string }) => app.teamId === chosen.id))
    return { user: whoami.user.id, team: chosen.id, name: chosen.name }
  }
  const a = await flow(hosted, exampleAlias)
  const b = await flow(selfHosted, selfHostedAlias)
  assert.equal(a.name, b.name)
  assert.notEqual(a.team, b.team)
  assert.notEqual(a.user, b.user)

  const crossed = [tool("call", { path: `${selfHostedAlias}.whoami`, input: { team: "acme" } })]
  const [fromHosted] = await hosted.gateway(crossed, [...allowed, ...allowFor(selfHostedAlias)])
  assert.deepEqual(fromHosted, { isError: true, content: [{ type: "text", text: "Tool unavailable. Search this profile for allowed reads." }] })
  assert.equal(hosted.calls().length, 3)
  assert.equal(selfHosted.calls().length, 3)
})

test("a failed self-hosted read does not fall back to the hosted or personal profile", async t => {
  const hosted = profile(t, alice)
  const personal = profile(t, bob, "vitehub-personal")
  const selfHosted = profile(t, dana, selfHostedAlias)
  const failed = await selfHosted.gateway([
    tool("call", { path: `${selfHostedAlias}.list_operations`, input: { team: "acme", id: "app_1" } }),
    tool("call", { path: `${selfHostedAlias}.whoami`, input: { team: "other" } }),
    tool("call", { path: "vitehub-personal.whoami", input: { team: "other" } }),
    tool("call", { path: `${exampleAlias}.list_apps`, input: { team: "acme" } }),
  ], [...allowFor(selfHostedAlias), ...allowFor("vitehub-personal"), ...allowed])
  assert.deepEqual(failed.map(result => result.content[0].text), [
    "Read 1 failed. No further calls were made.",
    "Read 1 failed. No further calls were made.",
    "Tool unavailable. Search this profile for allowed reads.",
    "Tool unavailable. Search this profile for allowed reads.",
  ])
  assert.deepEqual(selfHosted.calls().map(({ tool, input }) => [tool, input.team]), [["list_operations", "acme"], ["whoami", "other"]])
  assert.deepEqual(hosted.calls(), [])
  assert.deepEqual(personal.calls(), [])
  assert.deepEqual(selfHosted.writes(), [])
})
