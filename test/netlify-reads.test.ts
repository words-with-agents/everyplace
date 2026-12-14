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

const skill = readFileSync(new URL("../plugins/everyplace/skills/netlify-reads/SKILL.md", import.meta.url), "utf8")
const grantBlock = skill.match(/```sh grant\n([\s\S]*?)```/)![1]!
const granted = ["netlify-work.netlify-team-services-reader", "netlify-work.netlify-project-services-reader"]
const examplesFor = (alias: string): Call[] => [...skill.matchAll(/```json call\n([\s\S]*?)```/g)]
  .map(match => JSON.parse(match[1]!.replace("<alias>", alias)))
const examples = examplesFor("netlify-work")
const LISTS = { "netlify-work.netlify-team-services-reader": "get-teams", "netlify-work.netlify-project-services-reader": "get-projects" }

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
  assert.match(grantBlock, /--netlify-team "\$netlifyAlias:\$teamSlug"/)
  assert.doesNotMatch(grantBlock, /--allow|--prompt/)
  for (const path of granted) assert.equal(contract[path.replace(/^netlify-work\./, "") as Name].readOnly, true, path)
  assert.doesNotMatch(grantBlock, /updater|user-services|deploy|executor|execute/i)
  assert.match(skill, /codex mcp add "\$netlifyAlias" --url https:\/\/mcp\.netlify\.com\/mcp\n/)
  assert.match(skill, /Executor is out of scope/)
  assert.match(skill, /previously synced Everyplace workspace/)
  assert.match(skill, /cd -- "\$profile" && EVERYPLACE_HOME="\$everyplaceHome"/)
  assert.match(skill, /codex mcp logout "\$netlifyAlias"/)
  assert.match(skill, /codex mcp login "\$netlifyAlias"/)
  assert.equal(skill.match(/netlify-work/g)?.length, 1, "netlify-work is only a setup example")
})

test("every example selects only a list operation and matches Netlify's schema", () => {
  assert.deepEqual(examples.map(({ path, input }) => [path, input.selectSchema.operation]), Object.entries(LISTS))
  for (const { path, input } of examples) {
    assert.deepEqual(violations(contract[path.replace(/^netlify-work\./, "") as Name].inputSchema, input), [], path)
  }
  assert.deepEqual(examples[1]!.input.selectSchema.params, { teamSlug: "<team slug>" })
})

test("the skill names every other operation the granted tools can run and forbids it", () => {
  for (const path of granted) {
    const operations = contract[path.replace(/^netlify-work\./, "") as Name].inputSchema.properties!.selectSchema!.anyOf!
      .map(option => option.properties!.operation!.const!)
    for (const operation of operations.filter(operation => !Object.values(LISTS).includes(operation))) {
      assert.match(skill, new RegExp(`Never select [^.]*\`${operation}\``), operation)
    }
  }
  assert.match(skill, /The scoped gateway rejects other operations/)
})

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
    return text.trim().split("\n").map(line => JSON.parse(line).result)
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
  return { set, gateway, connection, calls, report }
}

const request = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const paths = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text).map((tool: { path: string }) => tool.path)
const unavailable = /Tool unavailable/

const projectsCall = { path: examples[1]!.path, input: { selectSchema: { operation: "get-projects", params: { teamSlug: "example-team" } } } }

// The skill's check, as an agent would run it through the gateway.
async function check(netlify: ReturnType<typeof profile>) {
  const [search, teamList, projectList, updater, identity] = await netlify.gateway([
    request("search", {}),
    request("call", examples[0]!),
    request("call", projectsCall),
    request("call", { path: "netlify-work.netlify-project-services-updater", input: { selectSchema: { operation: "update-project-name", params: { siteId: "site-1", name: "x" } } } }),
    request("call", { path: "netlify-work.netlify-user-services-reader", input: { selectSchema: { operation: "get-user" } } }),
  ])
  return {
    connection: await netlify.connection(),
    paths: paths(search),
    teams: teamList.isError ? null : JSON.parse(teamList.content[0].text).map((team: { id: string }) => team.id).sort(),
    projects: projectList.isError ? null : JSON.parse(projectList.content[0].text).length,
    denied: [updater, identity].map(result => result.isError === true && unavailable.test(result.content[0].text)),
  }
}

const responses = { "get-teams": reply(teams), "get-projects": reply(projects) }
test("the documented call templates work with a distinct configured alias", async t => {
  const alias = "netlify-personal"
  const calls = examplesFor(alias)
  const expectedPaths = Object.keys(LISTS).map(path => path.replace("netlify-work", alias))
  assert.deepEqual(calls.map(call => call.path), expectedPaths)
  const netlify = profile(t, alias)
  netlify.set(signedIn, responses)
  calls[1]!.input.selectSchema.params = { teamSlug: "example-team" }
  const [search, teamList, projectList, wrongAlias] = await netlify.gateway([
    request("search", {}), ...calls.map(call => request("call", call)), request("call", examples[0]!),
  ])
  assert.deepEqual(paths(search), expectedPaths)
  assert.deepEqual(JSON.parse(teamList.content[0].text), teams)
  assert.deepEqual(JSON.parse(projectList.content[0].text), projects)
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
  assert.deepEqual(netlify.calls(), [
    { tool: "netlify-team-services-reader", arguments: examples[0]!.input },
    { tool: "netlify-project-services-reader", arguments: projectsCall.input },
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
  assert.match(skill, /\*\*Renewal unverified\.\*\* Steps 1 and 4 passed, but step 2 was not observed/)
  assert.match(skill, /Never sign in, enter a password, approve a passkey or fill a form for the user/)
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

test("scoped reads reject extra operations, other teams and mixed batches before calling Netlify", async t => {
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
    ...blocked.map(call => request("call", call)),
    request("execute", { calls: [examples[0]!, blocked[0]!] }),
    request("execute", { calls: [examples[0]!, { ...projectsCall, use: { extra: { from: 0, select: "/value" } } }] }),
  ])
  assert.equal(results.length, blocked.length + 2)
  for (const result of results) assert.match(result.content[0].text, /Only the configured Netlify lists/)
  assert.throws(() => netlify.calls(), /ENOENT/)
  const [description] = await netlify.gateway([request("describe", { path: granted[1] })])
  assert.deepEqual(JSON.parse(description.content[0].text).inputSchema.const, projectsCall.input)
})

test("scoped mode refuses broader grants, unsafe slugs and other servers", async t => {
  const netlify = profile(t)
  const search = [request("search", {})]
  for (const flag of ["--allow", "--prompt", "--skills-from"]) {
    await assert.rejects(netlify.gateway(search, ["--netlify-team", "netlify-work:example-team", flag, "netlify-work.netlify-user-services-reader"]), /without other grants/)
  }
  await assert.rejects(netlify.gateway(search, ["--netlify-team", "netlify-work:../other"]), /team slug/)
  netlify.set(signedIn)
  assert.deepEqual(paths((await netlify.gateway(search, ["--netlify-team", "netlify-personal:example-team"]))[0]), [])
  for (const change of [{ httpOrigin: undefined }, { httpOrigin: "https://example.com" }, { httpUrl: "https://mcp.netlify.com/other" }, { authStatus: "bearerToken" }]) {
    netlify.set({ ...signedIn, ...change })
    assert.deepEqual(paths((await netlify.gateway(search))[0]), [])
  }
  assert.throws(() => netlify.calls(), /ENOENT/)
})
