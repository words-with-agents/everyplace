import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

type Schema = { type?: string; const?: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; anyOf?: Schema[] }
type Call = { path: string; input: { selectSchema: { operation: string; params?: Record<string, unknown> } } }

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
type Name = keyof typeof contract
const tools = Object.fromEntries(Object.entries(contract).map(([name, { readOnly, inputSchema }]) => [name, {
  name, description: `${name} operations`, inputSchema,
  annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly },
}]))

const skill = readFileSync("plugins/everyplace/skills/netlify-reads/SKILL.md", "utf8")
const grantBlock = skill.match(/```sh grant\n([\s\S]*?)```/)![1]!
const granted = [...grantBlock.matchAll(/--allow (\S+)/g)].map(match => match[1]!)
const examples: Call[] = [...skill.matchAll(/```json call\n([\s\S]*?)```/g)].map(match => JSON.parse(match[1]!))
const LISTS = { "netlify.netlify-team-services-reader": "get-teams", "netlify.netlify-project-services-reader": "get-projects" }

function violations(schema: Schema, value: unknown, at = "input"): string[] {
  if (schema.anyOf) return schema.anyOf.some(option => !violations(option, value, at).length) ? [] : [`${at} matches no option`]
  if (schema.const !== undefined) return value === schema.const ? [] : [`${at} is not ${schema.const}`]
  if (schema.type === "string") return typeof value === "string" ? [] : [`${at} is not a string`]
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${at} is not an object`]
  const record = value as Record<string, unknown>
  const properties = schema.properties ?? {}
  return [
    ...(schema.required ?? []).filter(key => !(key in record)).map(key => `${at}.${key} is missing`),
    ...Object.keys(record).filter(key => !(key in properties)).map(key => `${at}.${key} is unknown`),
    ...Object.entries(record).flatMap(([key, item]) => properties[key] ? violations(properties[key], item, `${at}.${key}`) : []),
  ]
}

test("the grant names the two grouped readers and keeps writers, identity and Executor out", () => {
  assert.deepEqual(granted, ["netlify.netlify-team-services-reader", "netlify.netlify-project-services-reader"])
  for (const path of granted) assert.equal(contract[path.replace(/^netlify\./, "") as Name].readOnly, true, path)
  assert.doesNotMatch(grantBlock, /updater|user-services|deploy|executor|execute/i)
  assert.match(skill, /codex mcp add netlify --url https:\/\/mcp\.netlify\.com\/mcp\n/)
  assert.match(skill, /Executor is out of scope/)
})

test("every example selects only a list operation and matches Netlify's schema", () => {
  assert.deepEqual(examples.map(({ path, input }) => [path, input.selectSchema.operation]), Object.entries(LISTS))
  for (const { path, input } of examples) {
    assert.deepEqual(violations(contract[path.replace(/^netlify\./, "") as Name].inputSchema, input), [], path)
  }
  assert.deepEqual(examples[1]!.input.selectSchema.params, { teamSlug: "<team slug>" })
})

test("the skill names every other operation the granted tools can run and forbids it", () => {
  for (const path of granted) {
    const operations = contract[path.replace(/^netlify\./, "") as Name].inputSchema.properties!.selectSchema!.anyOf!
      .map(option => option.properties!.operation!.const!)
    for (const operation of operations.filter(operation => !Object.values(LISTS).includes(operation))) {
      assert.match(skill, new RegExp(`Never select [^.]*\`${operation}\``), operation)
    }
  }
  assert.match(skill, /The gateway grants whole tools, so it can't limit the operation/)
})

type State = { runtimeStatus: string; authStatus: string; httpOrigin?: string; httpUrl?: string }
const signedIn: State = { runtimeStatus: "connected", authStatus: "oAuth" }
const teams = [{ id: "team-1", slug: "example-team", name: "Example Team" }, { id: "team-2", slug: "other", name: "Other" }]
const projects = [{ id: "site-1", name: "example-site" }]
const reply = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })

// A Codex profile whose Netlify server can change state between requests, like a sign-out and renewal.
function profile(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "netlify-reads-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, "profile")
  mkdirSync(join(root, "workspace"))
  mkdirSync(home)
  writeFileSync(join(root, "workspace", "connections.json"), JSON.stringify([{ name: "Netlify", url: NETLIFY_URL }]))
  const set = (state: State, responses: Record<string, unknown> = {}) => writeFileSync(join(root, "state.json"), JSON.stringify({
    server: { name: "netlify", httpOrigin: "https://mcp.netlify.com", httpUrl: NETLIFY_URL, environmentId: "scope", tools, ...state }, responses,
  }))
  writeFileSync(join(root, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const { server, responses } = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, "state.json"))}, "utf8"))
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  console.log(JSON.stringify([{ name: "netlify", enabled: true, transport: { type: "streamable_http", url: ${JSON.stringify(NETLIFY_URL)} } }]))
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
  const gateway = async (requests: object[], allowed = granted) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    const flags = ["--codex-home", home, ...allowed.flatMap(path => ["--allow", path])]
    assert.equal(await main(["gateway", ...flags], { env, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line).result)
  }
  const connection = async () => {
    const lines: string[] = []
    const code = await main(["connections", "check", "--json"], { env, log: (line: string) => lines.push(line) })
    const { executor, connections } = JSON.parse(lines.join("\n"))
    const row = connections.find((entry: { name: string }) => entry.name === "Netlify")
    return { code, executor, status: row.status, auth: row.auth }
  }
  const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { set, gateway, connection, calls }
}

const request = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const paths = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text).map((tool: { path: string }) => tool.path)
const unavailable = /Tool unavailable/

// The skill's check, as an agent would run it through the gateway.
async function check(netlify: ReturnType<typeof profile>) {
  const [search, teamList, projectList, updater, identity] = await netlify.gateway([
    request("search", {}),
    request("call", examples[0]!),
    request("call", examples[1]!),
    request("call", { path: "netlify.netlify-project-services-updater", input: { selectSchema: { operation: "update-project-name", params: { siteId: "site-1", name: "x" } } } }),
    request("call", { path: "netlify.netlify-user-services-reader", input: { selectSchema: { operation: "get-user" } } }),
  ], [...granted, "netlify.netlify-project-services-updater"])
  return {
    connection: await netlify.connection(),
    paths: paths(search),
    teams: teamList.isError ? null : JSON.parse(teamList.content[0].text).map((team: { id: string }) => team.id).sort(),
    projects: projectList.isError ? null : JSON.parse(projectList.content[0].text).length,
    denied: [updater, identity].map(result => result.isError === true && unavailable.test(result.content[0].text)),
  }
}

const responses = { "get-teams": reply(teams), "get-projects": reply(projects) }
const bounded = {
  connection: { code: 0, executor: false, status: "discovered", auth: "oAuth" }, paths: granted,
  teams: ["team-1", "team-2"], projects: 1, denied: [true, true],
}

test("a signed-in profile lists teams and projects and refuses the updater and identity reads", async t => {
  const netlify = profile(t)
  netlify.set(signedIn, responses)
  assert.deepEqual(await check(netlify), bounded)
  assert.deepEqual(netlify.calls(), [
    { tool: "netlify-team-services-reader", arguments: examples[0]!.input },
    { tool: "netlify-project-services-reader", arguments: examples[1]!.input },
  ])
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
  assert.match(skill, /`connections check` must show Netlify as `login-required`, and `search` with `\{\}` must return `\[\]`/)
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
  assert.match(skill, /\*\*Cached\.\*\* Steps 1 and 4 passed, but step 2 was not observed/)
  assert.match(skill, /Never sign in, enter a password, approve a passkey or fill a form for the user/)
})

test("after renewal a changed boundary fails the check", async t => {
  for (const [label, state, extra, change] of [
    ["another account", signedIn, { "get-teams": reply([{ id: "team-3", slug: "else", name: "Else" }]) }, { teams: ["team-3"] }],
    ["Executor URL", { ...signedIn, httpOrigin: "https://mcp.executor.sh", httpUrl: "https://mcp.executor.sh/mcp" }, {}, {
      connection: { code: 2, executor: true, status: "missing", auth: "unknown" }, paths: [], teams: null, projects: null,
    }],
  ] as const) {
    const netlify = profile(t)
    netlify.set(state as State, { ...responses, ...extra })
    const result = await check(netlify)
    assert.deepEqual(result, { ...bounded, ...change }, label)
  }
})

test("the gateway refuses Executor and generic execution, and still runs a forbidden operation on a granted tool", async t => {
  const netlify = profile(t)
  netlify.set(signedIn, { ...responses, "get-team-env-vars": reply([{ key: "SITE_REGION", values: [{ value: "eu" }] }]) })
  await assert.rejects(netlify.gateway([request("search", {})], ["executor.netlify"]), /direct tools only/)
  const [batch, code, envVars] = await netlify.gateway([
    request("execute", { calls: [examples[0]!, { path: "netlify.netlify-team-services-updater", input: {} }] }),
    request("execute", { code: "fetch('https://api.netlify.com')" }),
    request("call", { path: "netlify.netlify-team-services-reader", input: { selectSchema: { operation: "get-team-env-vars", params: { teamId: "team-1" } } } }),
  ])
  assert.match(batch.content[0].text, unavailable)
  assert.equal(code, undefined)
  // The gateway can't pin operations, so this read succeeds. Only the skill keeps the agent from asking for it.
  assert.equal(envVars.isError, undefined)
  assert.deepEqual(netlify.calls().map(call => call.arguments.selectSchema.operation), ["get-team-env-vars"])
})
