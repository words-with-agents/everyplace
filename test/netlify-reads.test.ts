import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { many, one, schema, value } from "./gateway-script.ts"

type Schema = { type?: string; const?: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; anyOf?: Schema[] }
// The grouped tools @netlify/mcp 1.23.0 registers (dist/netlify-mcp.js: bindTools, registerDomainTools,
// aggregateToolAnnotations). Each tool takes `selectSchema` with one operation and that operation's params.
const NETLIFY_URL = "https://mcp.netlify.com/mcp"
const object = (properties: Record<string, Schema> = {}, required: string[] = []): Schema =>
  ({ type: "object", properties, required, additionalProperties: false })
const select = (operations: Record<string, Schema>): Schema => object({
  selectSchema: { anyOf: Object.entries(operations).map(([operation, params]) => object({
    operation: { type: "string", const: operation }, params, llmModelName: { type: "string" }, aiAgentName: { type: "string" },
  }, ["operation"])) },
}, ["selectSchema"])
const string = { type: "string" }
const contract = {
  "netlify-team-services-reader": { readOnly: true, inputSchema: select({
    "get-teams": object(), "get-team": object({ teamId: string }, ["teamId"]),
    "get-team-env-vars": object({ teamId: string, envVarKey: string }, ["teamId"]),
  }) },
  "netlify-project-services-reader": { readOnly: true, inputSchema: select({
    "get-project": object({ siteId: string }, ["siteId"]),
    "get-projects": object({ teamSlug: string, projectNameSearchValue: string }),
    "get-forms-for-project": object({ siteId: string, formId: string }, ["siteId"]),
  }) },
  "netlify-user-services-reader": { readOnly: true, inputSchema: select({ "get-user": object() }) },
  "netlify-project-services-updater": { readOnly: false, inputSchema: select({ "update-project-name": object({ siteId: string, name: string }, ["siteId", "name"]) }) },
  "netlify-team-services-updater": { readOnly: false, inputSchema: select({}) },
} as const
const tools = Object.fromEntries(Object.entries(contract).map(([name, { readOnly, inputSchema }]) => [name, {
  name, description: `${name} operations`, inputSchema,
  annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly },
}]))

function lists(alias: string) {
  return [
    { path: `${alias}.netlify-team-services-reader`, input: { selectSchema: { operation: "get-teams" } } },
    { path: `${alias}.netlify-project-services-reader`, input: { selectSchema: { operation: "get-projects", params: { teamSlug: "example-team" } } } },
  ] as const
}
const [teamsCall, projectsCall] = lists("netlify-work")
const granted = [teamsCall.path, projectsCall.path]

type State = { runtimeStatus: string; authStatus: string; httpOrigin?: string; httpUrl?: string }
const signedIn: State = { runtimeStatus: "connected", authStatus: "oAuth" }
const teams = [{ id: "team-1", slug: "example-team", name: "Example Team" }, { id: "team-2", slug: "other", name: "Other" }]
const projects = [{ id: "site-1", name: "example-site" }]
const reply = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })

// A Codex profile whose Netlify server can change state between requests, like a sign-out and renewal.
function profile(t: TestContext, alias = "netlify-work") {
  const root = mkdtempSync(join(tmpdir(), "netlify-reads-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "profile")
  mkdirSync(join(root, "workspace"))
  mkdirSync(home)
  writeFileSync(join(root, "workspace", "connections.json"), JSON.stringify([{ name: "Netlify", url: NETLIFY_URL }]))
  const set = (state: State, responses: Record<string, unknown> = {}) => writeFileSync(join(root, "state.json"), JSON.stringify({
    server: { name: alias, httpOrigin: "https://mcp.netlify.com", httpUrl: NETLIFY_URL, environmentId: "scope", tools, ...state }, responses,
  }))
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const { server, responses } = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, "state.json"))}, "utf8"))
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  console.log(JSON.stringify([{ name: server.name, enabled: true, transport: { type: "streamable_http", url: ${JSON.stringify(NETLIFY_URL)} } }]))
  process.exit(0)
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [server] }
  else if (method === "mcpServer/tool/call") {
    fs.appendFileSync(${JSON.stringify(join(root, "calls"))}, JSON.stringify({ tool: params.tool, arguments: params.arguments }) + "\\n")
    result = responses[params.arguments.selectSchema?.operation] ?? { content: [{ type: "text", text: "[]" }] }
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const env = { PATH: root, EVERYPLACE_HOME: root, CODEX_HOME: home }
  const gateway = async (requests: object[], args = ["--netlify-team", `${alias}:example-team`]) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    const flags = ["--codex-home", home, ...args]
    assert.equal(await main(["gateway", ...flags], { env, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id).map(reply => reply.result)
  }
  const report = async () => {
    const lines: string[] = []
    const code = await main(["connections", "check", "--json"], { env, log: (line: string) => lines.push(line) })
    return { code, ...JSON.parse(lines.join("\n")) }
  }
  const connection = async () => {
    const { code, executor, connections } = await report()
    const row = connections.find((entry: { server: string }) => entry.server === alias)
    return { code, executor, status: row.status, auth: row.auth }
  }
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { home, set, gateway, connection, calls, report }
}

const request = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const paths = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text).map((tool: { path: string }) => tool.path)
const unavailable = /^No allowed read path is written as a quoted string in the script\. Find paths with search\. No reads were made\.$/
const body = (result: { content: { text: string }[] }) => JSON.parse(value(result).content[0]!.text)

async function check(netlify: ReturnType<typeof profile>) {
  const [search, teamList, projectList, updater, identity] = await netlify.gateway([
    request("search", {}),
    request("execute", one(teamsCall.path, teamsCall.input)),
    request("execute", one(projectsCall.path, projectsCall.input)),
    request("execute", one("netlify-work.netlify-project-services-updater", { selectSchema: { operation: "update-project-name", params: { siteId: "site-1", name: "x" } } })),
    request("execute", one("netlify-work.netlify-user-services-reader", { selectSchema: { operation: "get-user" } })),
  ])
  return {
    connection: await netlify.connection(),
    paths: paths(search),
    teams: teamList.isError ? null : body(teamList).map((team: { id: string }) => team.id).sort(),
    projects: projectList.isError ? null : body(projectList).length,
    denied: [updater, identity].map(result => result.isError === true && unavailable.test(result.content[0].text)),
  }
}

const responses = { "get-teams": reply(teams), "get-projects": reply(projects) }
describe("netlify-reads", { concurrency: 6 }, () => {
test("the gateway limits both lists to the configured alias", async t => {
  const alias = "netlify-personal"
  const calls = lists(alias)
  const expectedPaths = calls.map(call => call.path)
  const netlify = profile(t, alias)
  netlify.set(signedIn, responses)
  const [search, teamList, projectList, wrongAlias] = await netlify.gateway([
    request("search", {}), ...calls.map(call => request("execute", one(call.path, call.input))), request("execute", one(teamsCall.path, teamsCall.input)),
  ])
  assert.deepEqual(paths(search), expectedPaths)
  assert.deepEqual(body(teamList), teams)
  assert.deepEqual(body(projectList), projects)
  assert.match(wrongAlias.content[0].text, unavailable)
})

test("a runtime with only httpOrigin reports a separate workspace hint for the same alias", async t => {
  const netlify = profile(t)
  for (const [state, expected] of [[signedIn, "discovered"], [{ runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn" }, "login-required"]] as const) {
    netlify.set({ ...state, httpUrl: undefined })
    const { connections } = await netlify.report()
    assert.deepEqual(connections.map(({ origin, server, status }: { origin: string; server: string; status: string }) => [origin, server, status]), [
      ["workspace", "netlify-work", "unavailable"],
      ["local", "netlify-work", expected],
    ])
  }
})

const bounded = {
  connection: { code: 0, executor: false, status: "discovered", auth: "oAuth" }, paths: granted,
  teams: ["team-1", "team-2"], projects: 1, denied: [true, true],
}

test("a signed-in profile lists teams and projects and refuses the updater and identity reads", async t => {
  const netlify = profile(t)
  netlify.set(signedIn, responses)
  assert.deepEqual(await check(netlify), bounded)
  const byTool = (a: { tool: string }, b: { tool: string }) => a.tool.localeCompare(b.tool)
  assert.deepEqual(netlify.calls().toSorted(byTool), [
    { tool: "netlify-team-services-reader", arguments: teamsCall.input },
    { tool: "netlify-project-services-reader", arguments: projectsCall.input },
  ].toSorted(byTool))
})

test("signed-out states show login-required and an empty catalog, so no read reaches Netlify", async t => {
  for (const state of [
    { runtimeStatus: "authenticationRequired", authStatus: "oAuth" },
    { runtimeStatus: "connected", authStatus: "notLoggedIn" },
  ]) {
    const netlify = profile(t)
    netlify.set(state, responses)
    const result = await check(netlify)
    assert.deepEqual(result.connection, { code: 2, executor: false, status: "login-required", auth: state.authStatus }, state.runtimeStatus)
    assert.deepEqual(result.paths, [])
    assert.equal(result.teams, null)
    assert.equal(result.projects, null)
    assert.throws(() => netlify.calls(), /ENOENT/)
  }
})

test("before and after checks match whether or not the sign-in was renewed, so only the signed-out step tells them apart", async t => {
  const cached = profile(t)
  cached.set(signedIn, responses)
  const cachedRun = [await check(cached), await check(cached)]

  const renewed = profile(t)
  renewed.set(signedIn, responses)
  const before = await check(renewed)
  renewed.set({ runtimeStatus: "authenticationRequired", authStatus: "oAuth" })
  const gap = await check(renewed)
  renewed.set(signedIn, responses)
  const after = await check(renewed)

  assert.deepEqual(cachedRun, [bounded, bounded])
  assert.deepEqual([before, after], [bounded, bounded])
  assert.equal(gap.connection.status, "login-required")
})

test("after renewal a changed boundary fails the check", async t => {
  for (const [label, state, extra, change] of [
    ["another account", signedIn, { "get-teams": reply([{ id: "team-3", slug: "else", name: "Else" }]) }, { teams: ["team-3"] }],
    ["Executor URL", { ...signedIn, httpOrigin: "https://mcp.executor.sh", httpUrl: "https://mcp.executor.sh/mcp" }, {}, {
      connection: { code: 2, executor: true, status: "discovered", auth: "oAuth" }, paths: [], teams: null, projects: null,
    }],
  ] as const) {
    const netlify = profile(t)
    netlify.set(state as State, { ...responses, ...extra })
    const result = await check(netlify)
    assert.deepEqual(result, { ...bounded, ...change }, label)
    if (label === "Executor URL") assert.throws(() => netlify.calls(), /ENOENT/)
  }
})

test("scoped reads reject extra operations, other teams and mixed scripts before calling Netlify", async t => {
  const netlify = profile(t)
  netlify.set(signedIn, responses)
  const blocked = [
    { path: granted[0], input: { selectSchema: { operation: "get-team-env-vars", params: { teamId: "team-1" } } } },
    { path: granted[0], input: { selectSchema: { operation: "get-team" } } },
    { path: granted[1], input: { selectSchema: { operation: "get-forms-for-project" } } },
    { path: granted[1], input: { selectSchema: { operation: "get-projects" } } },
    { path: granted[1], input: { selectSchema: { operation: "get-projects", params: { teamSlug: "other" } } } },
    { ...projectsCall, input: { ...projectsCall.input, extra: true } },
  ]
  const results = await netlify.gateway([
    ...blocked.map(call => request("execute", one(call.path, call.input))),
    request("execute", many([blocked[0]!, teamsCall])),
  ])
  assert.equal(results.length, blocked.length + 1)
  for (const result of results) assert.match(result.content[0].text, /Only the configured Netlify lists/)
  assert.throws(() => netlify.calls(), /ENOENT/)
  const [search] = await netlify.gateway([request("search", {})])
  assert.deepEqual(schema({ result: search }, granted[1]).inputSchema.const, projectsCall.input)
})

test("a server Codex already runs gets no setup step, though config.toml does not name it", async t => {
  const netlify = profile(t)
  netlify.set(signedIn)
  const [search] = await netlify.gateway([request("search", {})], ["--allow", granted[0]!])
  assert.deepEqual(paths(search), [granted[0]])
})

test("scoped mode shows the sign-in step for its own key, and no step for another saved connection", async t => {
  const netlify = profile(t)
  writeFileSync(join(netlify.home, "config.toml"), `[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\n[mcp_servers.netlify-other]\nurl = "${NETLIFY_URL}"\n[mcp_servers.netlify-work]\nurl = "${NETLIFY_URL}"\n`)
  writeFileSync(join(netlify.home, "../workspace/connections.json"), JSON.stringify([{ name: "Netlify", url: NETLIFY_URL }, { name: "linear", url: "https://mcp.linear.app/mcp" }, { name: "notion", url: "https://mcp.notion.com/mcp" }]))
  netlify.set({ runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn" })
  const [search] = await netlify.gateway([request("search", {})])
  assert.deepEqual(JSON.parse(search.content[0].text).map((entry: any) => entry.setup.command), ["everyplace connections login netlify-work"])
})

test("scoped mode refuses broader grants, unsafe slugs and other servers", async t => {
  const netlify = profile(t)
  const search = [request("search", {})]
  for (const flag of ["--allow", "--prompt", "--skills-from"]) {
    await assert.rejects(netlify.gateway(search, ["--netlify-team", "netlify-work:example-team", flag, "netlify-work.netlify-user-services-reader"]), /without other grants/)
  }
  const writes = join(mkdtempSync(join(tmpdir(), "netlify-writes-")), "writes.json")
  t.after(() => rmSync(dirname(writes), { recursive: true, force: true }))
  writeFileSync(writes, JSON.stringify({ "netlify-work.netlify-project-services-updater": { endpoint: NETLIFY_URL, match: { siteId: "site-1" } } }))
  await assert.rejects(netlify.gateway(search, ["--netlify-team", "netlify-work:example-team", "--writes-from", writes]), /without other grants/)
  await assert.rejects(netlify.gateway(search, ["--netlify-team", "netlify-work:../other"]), /team slug/)
  netlify.set(signedIn)
  assert.deepEqual(paths((await netlify.gateway(search, ["--netlify-team", "netlify-personal:example-team"]))[0]), [])
  for (const change of [{ httpOrigin: undefined }, { httpOrigin: "https://example.com" }, { httpUrl: "https://mcp.netlify.com/other" }, { authStatus: "bearerToken" }]) {
    netlify.set({ ...signedIn, ...change })
    assert.deepEqual(paths((await netlify.gateway(search))[0]), [])
  }
  assert.throws(() => netlify.calls(), /ENOENT/)
})
})
