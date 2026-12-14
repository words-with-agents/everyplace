import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript skill script
import { checkGithubAccess, READONLY_URL, repoQuery, TOOLS } from "../plugins/everyplace/skills/github-access/check.mjs"

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; minimum?: number; maximum?: number }
type Tool = { name: string; annotations: { readOnlyHint?: boolean; destructiveHint?: boolean }; inputSchema: Schema; outputSchema: Schema }

// get_me and search_repositories from GitHub's MCP server, pinned in the fixture's `source`.
const fixture: { tools: Tool[] } = JSON.parse(readFileSync("test/fixtures/github-mcp-tools.json", "utf8"))
const tools = new Map(fixture.tools.map(tool => [tool.name, tool]))
const skill = readFileSync("plugins/everyplace/skills/github-access/SKILL.md", "utf8")

function violations(schema: Schema, value: unknown, at = "input"): string[] {
  const types = [schema.type ?? []].flat()
  if (types.includes("null") && value === null) return []
  if (types.includes("string")) return typeof value === "string" ? [] : [`${at} is not a string`]
  if (types.includes("boolean")) return typeof value === "boolean" ? [] : [`${at} is not a boolean`]
  if (types.includes("integer") || types.includes("number")) {
    if (typeof value !== "number" || (types.includes("integer") && !Number.isInteger(value))) return [`${at} is not a number`]
    return value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity) ? [`${at} is out of range`] : []
  }
  if (types.includes("array")) {
    return Array.isArray(value) ? value.flatMap((item, index) => violations(schema.items ?? {}, item, `${at}[${index}]`)) : [`${at} is not an array`]
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${at} is not an object`]
  const record = value as Record<string, unknown>
  const properties = schema.properties ?? {}
  return [
    ...(schema.required ?? []).filter(key => !(key in record)).map(key => `${at}.${key} is missing`),
    ...Object.entries(record).flatMap(([key, item]) => properties[key] ? violations(properties[key], item, `${at}.${key}`) : [`${at}.${key} is unknown`]),
  ]
}

// Synthetic accounts and repositories only.
const me = (login: string) => ({ login, id: 1, profile_url: `https://github.com/${login}` })
const found = (full_name: string, extra = {}) => ({
  total_count: 1, incomplete_results: false,
  items: [{ id: 2, name: full_name.split("/")[1], full_name, html_url: `https://github.com/${full_name}`, stargazers_count: 0,
    forks_count: 0, open_issues_count: 0, private: true, visibility: "private", fork: false, archived: false, ...extra }],
})
const none = { total_count: 0, incomplete_results: false, items: [] }

test("the two grants are read-only GitHub tools and every planned input matches their schemas", () => {
  assert.deepEqual(TOOLS, ["get_me", "search_repositories"])
  for (const name of TOOLS) {
    assert.equal(tools.get(name)?.annotations.readOnlyHint, true, name)
    assert.notEqual(tools.get(name)?.annotations.destructiveHint, true, name)
  }
  assert.deepEqual(violations(tools.get("get_me")!.inputSchema, {}), [])
  const query = repoQuery("acme/widgets")
  assert.deepEqual(violations(tools.get("search_repositories")!.inputSchema, query), [])
  assert.equal(query.query, "repo:acme/widgets fork:true")
  assert.deepEqual(violations(tools.get("get_me")!.outputSchema, { login: "octo-a" }), [])
  assert.deepEqual(violations(tools.get("search_repositories")!.outputSchema, {
    total_count: 1, incomplete_results: false, items: [{ full_name: "acme/widgets", private: true, visibility: "private", fork: false, archived: false }],
  }).filter(problem => !/(id|name|html_url|_count) is missing/.test(problem)), [])
  assert.match(skill, new RegExp(`--url ${READONLY_URL.replaceAll(".", "\\.")}\\n`))
  assert.match(skill, /--allow github-work\.get_me --allow github-work\.search_repositories/)
})

type Call = { name: string; args: Record<string, unknown> }

async function check(replies: unknown[], options: { registrations?: unknown[]; args?: string[]; home?: string } = {}) {
  const calls: Call[] = []
  const grants: unknown[] = []
  let closed = 0
  const env = { CODEX_HOME: options.home ?? join(tmpdir(), "github-profile-a") }
  const result = await checkGithubAccess(options.args ?? ["github", "octo-a", "acme/widgets"], {
    env,
    list: async () => options.registrations ?? [{ name: "github", enabled: true, auth_status: "o_auth", transport: { type: "streamable_http", url: READONLY_URL } }],
    connect: async (profile: unknown, allowed: unknown) => {
      grants.push([profile, allowed])
      const queue = [...replies]
      return {
        call: async (name: string, args: Record<string, unknown>) => {
          calls.push({ name, args })
          return queue.shift()
        },
        close: async () => { closed++ },
      }
    },
  })
  return { result, calls, grants, closed, env }
}

const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
const error = (message: string) => ({ isError: true, content: [{ type: "text", text: message }] })
const listed = (...paths: string[]) => text(paths.map(path => ({ path, description: "" })))
const both = listed("github.get_me", "github.search_repositories")
const batch = (...results: unknown[]) => text(results)

test("a pass checks identity, then one repository search and identity again in the same gateway session", async () => {
  const { result, calls, grants, closed, env } = await check([both, text(me("octo-a")), batch(text(found("acme/widgets")), text(me("Octo-A")))])
  assert.deepEqual(result, {
    ok: true, server: "github", login: "octo-a", repo: "acme/widgets", visibility: "private", archived: false, fork: false,
    grants: ["github.get_me", "github.search_repositories"],
  })
  assert.deepEqual(grants, [[env, ["github.get_me", "github.search_repositories"]]])
  assert.deepEqual(calls, [
    { name: "search", args: {} },
    { name: "call", args: { path: "github.get_me", input: {} } },
    { name: "execute", args: { calls: [
      { path: "github.search_repositories", input: repoQuery("acme/widgets") },
      { path: "github.get_me", input: {} },
    ] } },
  ])
  assert.equal(closed, 1)
})

test("bad input or a registration other than one enabled read-only GitHub server never starts the gateway", async () => {
  const row = { name: "github", enabled: true, auth_status: "o_auth", transport: { type: "streamable_http", url: READONLY_URL } }
  for (const args of [["github", "octo-a"], ["github", "octo a", "acme/widgets"], ["github", "octo-a", "acme"],
    ["github", "octo-a", "acme/widgets/extra"], ["github", "octo-a", "acme/.."], ["git.hub", "octo-a", "acme/widgets"]]) {
    const { result, grants } = await check([], { args })
    assert.equal(result.outcome, "invalid_input", JSON.stringify(args))
    assert.deepEqual(grants, [])
  }
  assert.equal((await check([], { home: "relative/profile" })).result.outcome, "invalid_input")
  for (const registrations of [[], [row, row], [{ ...row, enabled: false }], [{ ...row, name: "github-work" }],
    ...["https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com/mcp/x/all", "https://api.githubcopilot.com/mcp/readonly?x=1",
      "https://mcp.executor.sh/mcp", "https://api.githubcopilot.com.invalid/mcp/readonly"]
      .map(url => [{ ...row, transport: { ...row.transport, url } }]),
    [{ ...row, transport: { type: "stdio", command: "github-mcp-server" } }]]) {
    const { result, grants } = await check([], { registrations })
    assert.equal(result.outcome, "registration", JSON.stringify(registrations))
    assert.deepEqual(grants, [])
  }
  for (const auth_status of ["not_logged_in", "unsupported", undefined]) {
    const { result, grants } = await check([], { registrations: [{ ...row, auth_status }] })
    assert.equal(result.outcome, "auth_missing")
    assert.deepEqual(grants, [])
  }
  const trailing = await check([both, text(me("octo-a")), batch(text(found("acme/widgets")), text(me("octo-a")))],
    { registrations: [{ ...row, auth_status: "bearer_token", transport: { ...row.transport, url: READONLY_URL + "/" } }] })
  assert.equal(trailing.result.ok, true)
})

test("tool absence is reported only when the server is evidently connected", async () => {
  const none = await check([listed()])
  assert.equal(none.result.outcome, "connection_unavailable")
  const one = await check([listed("github.get_me")])
  assert.equal(one.result.outcome, "tool_absent")
  assert.match(one.result.reason, /github\.search_repositories/)
  const wide = await check([listed("github.get_me", "github.search_repositories", "github.create_issue")])
  assert.equal(wide.result.outcome, "grant_widened")
  for (const run of [none, one, wide]) assert.deepEqual(run.calls.map(call => call.name), ["search"])
})

test("another signed-in account stops the check before any repository read", async () => {
  const other = await check([both, text(me("octo-b"))])
  assert.equal(other.result.outcome, "wrong_identity")
  assert.doesNotMatch(JSON.stringify(other.result), /octo-b/)
  assert.deepEqual(other.calls.map(call => call.name), ["search", "call"])
  const changed = await check([both, text(me("octo-a")), batch(text(found("acme/widgets")), text(me("octo-b")))])
  assert.equal(changed.result.outcome, "wrong_identity")
  assert.equal(changed.result.repo, undefined)
})

test("GitHub errors stay undifferentiated because the gateway withholds their cause", async () => {
  const identity = await check([both, error("Read 1 failed. No further calls were made.")])
  assert.equal(identity.result.outcome, "identity_failed")
  assert.match(identity.result.reason, /rate limit/)
  assert.deepEqual(identity.calls.map(call => call.name), ["search", "call"])
  const repo = await check([both, text(me("octo-a")), error("Read 1 failed. No further calls were made.")])
  assert.equal(repo.result.outcome, "repo_failed")
  assert.match(repo.result.reason, /repository name.*credential.*rate limit/)
  const hidden = await check([both, text(me("octo-a")), error("Could not complete the read. Check the selected Codex profile and its connections.")])
  assert.equal(hidden.result.outcome, "gateway_failed")
  assert.doesNotMatch(hidden.result.reason, /repository name/)
  assert.match(skill, /repo_failed.*HTTP 422.*repository name/)
  const recheck = await check([both, text(me("octo-a")), error("Read 2 failed. No further calls were made.")])
  assert.equal(recheck.result.outcome, "identity_failed")
  const withheld = await check([both, text(me("octo-a")), error("Stopped before returning potentially sensitive data.")])
  assert.equal(withheld.result.outcome, "withheld")
  const gone = await check([both, error("Tool unavailable. Search this profile for allowed reads.")])
  assert.equal(gone.result.outcome, "connection_unavailable")
  const broken = await check([both, error("Could not complete the read. Check the selected Codex profile and its connections.")])
  assert.equal(broken.result.outcome, "gateway_failed")
})

test("incomplete replies cannot establish identity, visibility or missing access", async () => {
  const identity = await check([both, text({})])
  assert.equal(identity.result.outcome, "unexpected_result")
  assert.equal(identity.calls.length, 2)
  const repo = found("acme/widgets")
  for (const search of [{ ...repo, incomplete_results: true }, { ...repo, items: null }, found("acme/widgets", { private: undefined, visibility: undefined }), found("acme/widgets", { visibility: "unknown" })]) {
    const { result } = await check([both, text(me("octo-a")), batch(text(search), text(me("octo-a")))])
    assert.equal(result.outcome, "unexpected_result")
  }
})

test("an empty or different search result means the repository is not visible to the checked account", async () => {
  for (const search of [none, found("acme/widgets-old"), { ...found("acme/widgets"), total_count: 0 }]) {
    const { result } = await check([both, text(me("octo-a")), batch(text(search), text(me("octo-a")))])
    assert.equal(result.outcome, "repo_not_visible", JSON.stringify(search))
  }
  const { result } = await check([both, text(me("octo-a")), batch(text({ message: "odd" }), text(me("octo-a")))])
  assert.equal(result.outcome, "unexpected_result")
  const publicFork = await check([both, text(me("octo-a")), batch(text(found("Acme/Widgets", { private: false, visibility: "public", fork: true })), text(me("octo-a")))])
  assert.deepEqual([publicFork.result.repo, publicFork.result.visibility, publicFork.result.fork], ["Acme/Widgets", "public", true])
})

test("repository access is confirmed without guessing omitted visibility", async () => {
  for (const [privateFlag, visibility, expected] of [[true, undefined, null], [false, undefined, null], [true, "internal", "internal"]] as const) {
    const search = found("Acme/Widgets", { private: privateFlag, visibility })
    const { result } = await check([both, text(me("octo-a")), batch(text(search), text(me("octo-a")))])
    assert.equal(result.ok, true)
    assert.equal(result.visibility, expected)
  }
})

// End to end: this script, the real `everyplace gateway`, and a fake `codex` that plays GitHub's remote server per profile.
function fakeComputer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "everyplace-github-access-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, "bin")
  mkdirSync(bin)
  const log = join(root, "codex.log")
  const keyring = join(root, "keyring.json")
  const credentials = new Map<string, { login: string; repos: string[] }>()
  writeFileSync(join(bin, "everyplace"), `#!${process.execPath}\nimport(${JSON.stringify(resolve("cli/bin/everyplace.mjs"))})\n`, { mode: 0o700 })
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
const { appendFileSync, createReadStream, readFileSync, realpathSync, writeSync } = require("node:fs")
const home = process.env.CODEX_HOME
const { alias } = JSON.parse(readFileSync(home + "/fake.json", "utf8"))
const url = ${JSON.stringify(READONLY_URL)}
const keyring = JSON.parse(readFileSync(${JSON.stringify(keyring)}, "utf8"))
const aliases = [alias, "github-other"]
const record = entry => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ home, ...entry }) + "\\n")
const reply = value => writeSync(1, JSON.stringify(value) + "\\n")
const text = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
const tool = name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  if (process.cwd() !== realpathSync(home) || process.env.EVERYPLACE_GATEWAY !== "1") process.exit(2)
  record({ command: "list" })
  reply(aliases.map(name => ({ name, enabled: true, auth_status: "o_auth", transport: { type: "streamable_http", url } })))
} else {
  const servers = aliases.map(name => ({ name, runtimeStatus: "connected", authStatus: "oAuth",
    httpOrigin: "https://api.githubcopilot.com", tools: Object.fromEntries(["get_me", "search_repositories", "create_or_update_file", "list_commits"].map(n => [n, tool(n)])) }))
  require("node:readline").createInterface({ input: createReadStream(null, { fd: 0 }) }).on("line", line => {
    const { id, method, params } = JSON.parse(line)
    if (method === "initialized") return
    let result = {}
    if (method === "thread/start") result = { thread: { id: "thread" } }
    if (method === "mcpServerStatus/list") result = { data: servers, nextCursor: null }
    if (method === "mcpServer/tool/call") {
      record({ command: "tool", server: params.server, tool: params.tool, arguments: params.arguments })
      const credential = keyring[JSON.stringify([params.server, url])]
      result = params.tool === "get_me" && credential ? text({ login: credential.login, id: 1 })
        : params.tool === "search_repositories" && credential ? text(credential.repos.includes(params.arguments.query.split(" ")[0].slice(5)) ? ${JSON.stringify(found("acme/widgets"))} : ${JSON.stringify(none)})
        : { isError: true, content: [{ type: "text", text: "not granted" }] }
    }
    reply({ id, result })
  })
}
`, { mode: 0o700 })
  const profile = (name: string, alias: string, login: string, repos: string[]) => {
    const home = join(root, name)
    mkdirSync(home)
    writeFileSync(join(home, "fake.json"), JSON.stringify({ alias }))
    credentials.set(JSON.stringify([alias, READONLY_URL]), { login, repos })
    writeFileSync(keyring, JSON.stringify(Object.fromEntries(credentials)))
    return home
  }
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { bin, profile, calls }
}

function documentedAlias(label: string) {
  const aliasTemplate = skill.match(/^server="([^"]+)"$/m)?.[1] ?? skill.match(/codex mcp add (github) /)?.[1]
  assert.ok(aliasTemplate)
  return aliasTemplate.replace("<profile-label>", label)
}

test("the documented setup keeps two sign-ins separate in an alias-and-URL keyring", () => {
  const key = (label: string) => JSON.stringify([documentedAlias(label), READONLY_URL])
  const keyring = new Map([[key("work"), "octo-a"], [key("personal"), "octo-b"]])
  assert.equal(keyring.get(key("work")), "octo-a")
  assert.equal(keyring.get(key("personal")), "octo-b")
  assert.match(skill, /codex mcp add "\$server" --url/)
  assert.match(skill, /codex mcp login "\$server"/)
  assert.match(skill, /check\.mjs" "\$server" "\$login" "\$repo"/)
})

test("separate profiles are checked through the real gateway with only the two grants on the chosen registration", async t => {
  const computer = fakeComputer(t)
  const workAlias = documentedAlias("work")
  const personalAlias = documentedAlias("personal")
  const work = computer.profile("work", workAlias, "octo-a", ["acme/widgets"])
  const personal = computer.profile("personal", personalAlias, "octo-b", ["acme/widgets"])
  const run = (home: string, alias: string) => checkGithubAccess([alias, "octo-a", "acme/widgets"], { env: { PATH: computer.bin, CODEX_HOME: home } })

  const passed = await run(work, workAlias)
  assert.equal(passed.ok, true, JSON.stringify(passed))
  const refused = await run(personal, personalAlias)
  assert.equal(refused.outcome, "wrong_identity")

  const tools = computer.calls().filter(entry => entry.command === "tool")
  assert.deepEqual(tools, [
    { home: work, command: "tool", server: workAlias, tool: "get_me", arguments: {} },
    { home: work, command: "tool", server: workAlias, tool: "search_repositories", arguments: repoQuery("acme/widgets") },
    { home: work, command: "tool", server: workAlias, tool: "get_me", arguments: {} },
    { home: personal, command: "tool", server: personalAlias, tool: "get_me", arguments: {} },
  ])
  assert.deepEqual(computer.calls().filter(entry => entry.command === "list").map(entry => entry.home), [work, personal])
})
