import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

// Input parameters of Linear's hosted MCP tools (https://mcp.linear.app/mcp/readonly), as recorded from the server's own
// tool schemas at https://policylayer.com/tools/linear/<tool>.md (read 2026-12-14). Linear's docs list no schemas and the
// server needs a sign-in to list tools. The synthetic outputs model fields reported in hosted /mcp recordings,
// not an authenticated capture of /mcp/readonly. Strict input objects catch misspelled fields.
const text = v.string()
const Inputs: Record<string, v.GenericSchema> = {
  list_teams: v.strictObject({
    after: v.optional(text), before: v.optional(text), limit: v.optional(v.pipe(v.number(), v.maxValue(250))), query: v.optional(text),
    orderBy: v.optional(text), createdAt: v.optional(text), updatedAt: v.optional(text), includeArchived: v.optional(v.boolean()),
  }),
  get_team: v.strictObject({ query: text }),
  list_projects: v.strictObject({
    after: v.optional(text), before: v.optional(text), limit: v.optional(v.pipe(v.number(), v.maxValue(250))), teamId: v.optional(text),
    orderBy: v.optional(text), createdAt: v.optional(text), updatedAt: v.optional(text), includeArchived: v.optional(v.boolean()),
  }),
  get_project: v.strictObject({ query: text }),
  list_issues: v.strictObject({
    team: v.optional(text), project: v.optional(text), after: v.optional(text), before: v.optional(text), cycle: v.optional(text),
    label: v.optional(text), limit: v.optional(v.pipe(v.number(), v.maxValue(250))), query: v.optional(text), state: v.optional(text),
    orderBy: v.optional(text), assignee: v.optional(text), delegate: v.optional(text),
  }),
  get_issue: v.strictObject({ id: text }),
}
const READ_TOOLS = Object.keys(Inputs)
const WRITE_TOOLS = ["create_issue", "update_issue", "create_comment", "create_project", "update_project"]
const OTHER_READS = ["list_comments", "list_users", "get_user", "list_my_issues", "list_documents"]

const alias = "linear-work"
const skill = readFileSync("plugins/everyplace/skills/linear-reads/SKILL.md", "utf8")
const blocks = (tag: string) => [...skill.matchAll(new RegExp("```" + tag + "\\n([\\s\\S]*?)```", "g"))].map(match => match[1]!)
const examples = blocks("json call").map(body => JSON.parse(body) as { path: string, input: Record<string, unknown> })
const allowTemplates = [...blocks("sh gateway")[0]!.matchAll(/--allow "([^"]+)"/g)].map(match => match[1]!)
const allowFor = (server: string) => allowTemplates.map(path => path.replace("${server}", server))
const READS = READ_TOOLS.map(name => `${alias}.${name}`)

type Team = { id: string, key: string, name: string }
type Project = { id: string, uuid: string, name: string, teamIds: string[], url: string }
type Issue = { id: string, uuid: string, title: string, teamId: string, projectId: string, url: string }
type Workspace = { slug: string, teams: Team[], projects: Project[], issues: Issue[] }

// Two teams in one workspace, each with a project called "Launch". Only names tell them apart from the user's side.
const eng = { id: "team-eng-uuid", key: "ENG", name: "Engineering" }
const ops = { id: "team-ops-uuid", key: "OPS", name: "Operations" }
const acme: Workspace = {
  slug: "acme",
  teams: [eng, ops],
  projects: [
    { id: "P-ENG-1", uuid: "proj-eng-launch", name: "Launch", teamIds: [eng.id], url: "https://linear.app/acme/project/launch-1a2b" },
    { id: "P-OPS-1", uuid: "proj-ops-launch", name: "Launch", teamIds: [ops.id], url: "https://linear.app/acme/project/launch-3c4d" },
  ],
  issues: [
    { id: "ENG-1", uuid: "iss-1", title: "Ship export", teamId: eng.id, projectId: "proj-eng-launch", url: "https://linear.app/acme/issue/ENG-1/ship-export" },
    { id: "OPS-7", uuid: "iss-2", title: "Rotate pager", teamId: ops.id, projectId: "proj-ops-launch", url: "https://linear.app/acme/issue/OPS-7/rotate-pager" },
  ],
}
const home: Workspace = {
  slug: "home-lab",
  teams: [{ id: "team-home-uuid", key: "ENG", name: "Engineering" }],
  projects: [{ id: "P-ENG-1", uuid: "proj-home-launch", name: "Launch", teamIds: ["team-home-uuid"], url: "https://linear.app/home-lab/project/launch-9f" }],
  issues: [{ id: "ENG-1", uuid: "iss-9", title: "Fix shelf", teamId: "team-home-uuid", projectId: "proj-home-launch", url: "https://linear.app/home-lab/issue/ENG-1/fix-shelf" }],
}

// A Codex app-server with one signed-in Linear connection. `granted` models the team subset chosen on Linear's consent
// screen: teams outside it behave as if they did not exist, which is what Linear does for an unreachable entity.
function profile(t: TestContext, workspace: Workspace, granted = workspace.teams.map(team => team.id), options: { server?: string, readOnly?: string[] } = {}) {
  const { server = alias, readOnly = [...READ_TOOLS, ...OTHER_READS] } = options
  const dir = mkdtempSync(join(tmpdir(), "linear-reads-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const assert = require("node:assert/strict")
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(dir)})
const server = ${JSON.stringify(server)}
const ws = ${JSON.stringify(workspace)}
const granted = new Set(${JSON.stringify(granted)})
const readOnly = new Set(${JSON.stringify(readOnly)})
const names = ${JSON.stringify([...READ_TOOLS, ...OTHER_READS, ...WRITE_TOOLS])}
const tools = Object.fromEntries(names.map(name => [name, { name, description: "Linear " + name, inputSchema: { type: "object" },
  annotations: readOnly.has(name) ? { readOnlyHint: true, destructiveHint: false } : { readOnlyHint: false, destructiveHint: false } }]))
const teams = ws.teams.filter(team => granted.has(team.id))
const projects = ws.projects.filter(project => project.teamIds.some(id => granted.has(id)))
const issues = ws.issues.filter(issue => granted.has(issue.teamId))
const fail = () => ({ content: [{ type: "text", text: "Entity not found" }], isError: true })
const answer = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
// Like Linear, filters and lookups take an ID or a name.
const byRef = (list, ref, ...fields) => list.filter(item => item.id === ref || fields.some(field => item[field] === ref))
function handle(tool, input) {
  if (tool === "list_teams") return answer({ teams })
  if (tool === "get_team") return byRef(teams, input.query, "key", "name")[0] ? answer(byRef(teams, input.query, "key", "name")[0]) : fail()
  if (tool === "list_projects") return answer({ projects: projects.filter(project => !input.teamId || project.teamIds.includes(input.teamId)) })
  if (tool === "get_project") {
    const project = byRef(projects, input.query, "uuid", "name")[0]
    return project ? answer(project) : fail()
  }
  if (tool === "list_issues") {
    const team = input.team && byRef(teams, input.team, "key", "name")
    const project = input.project && projects.filter(project => project.uuid === input.project || project.name === input.project)
    if ((team && !team.length) || (project && !project.length)) return fail()
    return answer({ issues: issues.filter(issue => (!team || team.some(t => t.id === issue.teamId)) && (!project || project.some(p => p.uuid === issue.projectId))) })
  }
  if (tool === "get_issue") {
    const issue = issues.find(issue => issue.id === input.id || issue.uuid === input.id)
    if (!issue) return fail()
    const team = teams.find(team => team.id === issue.teamId), project = projects.find(project => project.uuid === issue.projectId)
    return answer({ ...issue, team: team.name, project: project.name })
  }
  fs.appendFileSync("writes", tool + "\\n")
  return answer({ success: true })
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [{ name: server, runtimeStatus: "connected", authStatus: "oAuth",
    httpUrl: "https://mcp.linear.app/mcp/readonly", environmentId: "local", tools }] }
  else if (method === "mcpServer/tool/call") {
    assert.equal(params.server, server)
    fs.appendFileSync("calls", JSON.stringify({ tool: params.tool, input: params.arguments }) + "\\n")
    result = handle(params.tool, params.arguments)
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const lines = (file: string) => existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").trim().split("\n") : []
  const gateway = async (requests: object[], allow = allowFor(server)) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let body = ""
    output.on("data", chunk => body += chunk)
    const flags = ["--codex-home", dir, ...allow.flatMap(path => ["--allow", path])]
    assert.equal(await main(["gateway", ...flags], { env: { PATH: dir, CODEX_HOME: "/wrong" }, input, output }), 0)
    return body.trim().split("\n").map(line => JSON.parse(line).result)
  }
  return {
    gateway,
    calls: () => lines("calls").map(line => JSON.parse(line) as { tool: string, input: Record<string, unknown> }),
    writes: () => lines("writes"),
  }
}
const tool = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const call = (path: string, input: object) => tool("call", { path, input })
const parsed = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text)
const FAILED = "Read 1 failed. No further calls were made."
// The skill's examples with the IDs the earlier reads returned for the ENG team and its Launch project.
const fill = (input: Record<string, unknown>, team: Team, project: Project, issue: string) => JSON.parse(JSON.stringify(input)
  .replaceAll("<team id>", team.id).replaceAll("<project uuid>", project.uuid).replaceAll("<issue identifier>", issue))

test("the skill's examples match Linear's tool inputs and filter by ID, never by name", () => {
  assert.deepEqual(allowFor(alias), READS)
  assert.deepEqual(examples.map(example => example.path), READS)
  assert.equal(blocks("json execute").length, 0)
  for (const { path, input } of examples) v.parse(Inputs[path.slice(alias.length + 1)]!, input)
  const inputs = Object.fromEntries(examples.map(({ path, input }) => [path.slice(alias.length + 1), input]))
  assert.deepEqual(inputs.get_team, { query: "<team id>" })
  assert.equal(inputs.list_projects!.teamId, "<team id>")
  assert.deepEqual(inputs.get_project, { query: "<project uuid>" })
  assert.equal(inputs.list_issues!.team, "<team id>")
  assert.equal(inputs.list_issues!.project, "<project uuid>")
  assert.deepEqual(inputs.get_issue, { id: "<issue identifier>" })
  assert.match(blocks("sh")[0]!, /codex mcp add "\$server" --url https:\/\/mcp\.linear\.app\/mcp\/readonly$/m)
})

test("the skill's examples read one team, its project and a named issue through the gateway", async t => {
  const { gateway, calls, writes } = profile(t, acme)
  const work = examples.map(({ path, input }) => call(path, fill(input, eng, acme.projects[0]!, "ENG-1")))
  const results = await gateway([tool("search", {}), ...work])
  for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result))
  const [search, teams, team, projects, project, issues, issue] = results.map(parsed)
  assert.deepEqual(search.map((entry: { path: string }) => entry.path), READS)
  assert.deepEqual(teams.teams.filter((t: Team) => t.key === "ENG").map((t: Team) => t.id), [eng.id])
  assert.deepEqual([team.id, team.key], [eng.id, "ENG"])
  assert.deepEqual(projects.projects.filter((p: Project) => p.name === "Launch").map((p: Project) => [p.id, p.uuid]), [["P-ENG-1", "proj-eng-launch"]])
  assert.equal(project.uuid, "proj-eng-launch")
  assert.ok(project.url.startsWith(`https://linear.app/${acme.slug}/`))
  assert.deepEqual(issues.issues.map((issue: Issue) => [issue.id, issue.teamId, issue.projectId]), [["ENG-1", eng.id, project.uuid]])
  assert.ok(issues.issues.every((issue: Issue) => issue.url.startsWith(`https://linear.app/${acme.slug}/issue/`)))
  assert.deepEqual([issue.id, issue.teamId, issue.projectId], ["ENG-1", eng.id, project.uuid])
  assert.ok(issue.url.startsWith(`https://linear.app/${acme.slug}/issue/`))
  assert.deepEqual(calls().map(entry => entry.tool), READ_TOOLS)
  assert.deepEqual(writes(), [])
})

test("a project name is ambiguous across teams, which is why the skill passes IDs", async t => {
  const { gateway } = profile(t, acme)
  const [byName, byUuid, projectByName] = await gateway([
    call(`${alias}.list_issues`, { project: "Launch", limit: 25 }),
    call(`${alias}.list_issues`, { team: eng.id, project: "proj-eng-launch", limit: 25 }),
    call(`${alias}.get_project`, { query: "Launch" }),
  ])
  assert.deepEqual(parsed(byName).issues.map((issue: Issue) => issue.id), ["ENG-1", "OPS-7"])
  assert.deepEqual(parsed(byUuid).issues.map((issue: Issue) => issue.id), ["ENG-1"])
  assert.equal(parsed(projectByName).name, "Launch")
  assert.match(skill, /If no team or more than one team has that key, show nothing and stop/)
  assert.match(skill, /If several match, ask the user for the project's link/)
  assert.match(skill, /For every returned issue, require an `id` starting with `<team key>-`/)
  assert.match(skill, /a `teamId` equal to the selected team's `id`, a `projectId` equal to the selected project's `uuid`/)
  assert.match(skill, /pass its continuation cursor as `after` on the same tool with all other inputs unchanged/)
  assert.match(skill, /tell the user that these are partial results/)
  assert.match(skill, /Add `state`, `label`, `assignee` or `query` only when the user asks, and only alongside both `team` and `project`/)
})

test("a team outside the granted subset is denied and the skill does not widen access", async t => {
  const { gateway, calls } = profile(t, acme, [eng.id])
  const results = await gateway([
    call(`${alias}.get_issue`, { id: "OPS-7" }),
    call(`${alias}.list_issues`, { team: ops.id, project: "proj-ops-launch" }),
    call(`${alias}.get_team`, { query: ops.id }),
    call(`${alias}.list_teams`, {}),
  ])
  assert.deepEqual(results.slice(0, 3).map(result => result.content[0].text), [FAILED, FAILED, FAILED])
  assert.deepEqual(parsed(results[3]).teams.map((team: Team) => team.key), ["ENG"])
  assert.equal(calls().length, 4)
  assert.match(skill, /check that the identifier's prefix \(`ENG` in `ENG-123`\) equals the chosen team's key\. If it doesn't, refuse/)
  assert.match(skill, /A team that the connection wasn't granted gets the same error as one that doesn't exist/)
  assert.match(skill, /Don't retry with another team, a name instead of an ID, another tool, another profile or Linear's full endpoint, and don't sign in again or widen the team selection/)
  assert.match(skill, /Never ask for or follow an identifier that came from a result/)
})

test("writes, other reads and tools Linear doesn't mark read-only stay out of the gateway", async t => {
  // Only the six reads the skill grants carry Linear's read-only mark here, minus get_issue.
  const { gateway, calls, writes } = profile(t, acme, undefined, { readOnly: READ_TOOLS.filter(name => name !== "get_issue") })
  const extra = [...WRITE_TOOLS, ...OTHER_READS].map(name => `${alias}.${name}`)
  const [search, unmarked, ...refused] = await gateway([
    tool("search", {}),
    call(`${alias}.get_issue`, { id: "ENG-1" }),
    ...extra.map(path => call(path, { issueId: "ENG-1", title: "x" })),
    tool("execute", { calls: [{ path: `${alias}.list_teams`, input: {} }, { path: `${alias}.create_issue`, input: { title: "x" } }] }),
  ], [...allowFor(alias), ...extra])
  // get_issue lost its read-only mark, so the gateway hides it; the skill then stops at the search check.
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS.filter(path => !path.endsWith(".get_issue")))
  const unavailable = "Tool unavailable. Search this profile for allowed reads."
  for (const result of [unmarked, ...refused]) assert.equal(result.content[0].text, unavailable)
  assert.deepEqual(writes(), [])
  assert.ok(calls().every(entry => !WRITE_TOOLS.includes(entry.tool)))
  assert.match(skill, /confirm it lists exactly the six granted paths for this alias\. If a path is missing/)
  assert.match(skill, /Never add another Linear tool to this command, and never register `https:\/\/mcp\.linear\.app\/mcp`/)
})

test("each workspace has its own profile and alias, and a wrong workspace shows up in the URL", async t => {
  const work = profile(t, acme)
  const personal = profile(t, home, undefined, { server: "linear-personal" })
  // The same team key and project name exist in both workspaces; only the URL slug tells them apart.
  const [project, issue] = await personal.gateway([
    call("linear-personal.get_project", { query: "proj-home-launch" }),
    call("linear-personal.get_issue", { id: "ENG-1" }),
  ])
  assert.ok(!parsed(project).url.startsWith(`https://linear.app/${acme.slug}/`))
  const [workIssue] = await work.gateway([call(`${alias}.get_issue`, { id: "ENG-1" })])
  assert.equal(parsed(issue).id, parsed(workIssue).id)
  assert.notEqual(new URL(parsed(issue).url).pathname.split("/")[1], new URL(parsed(workIssue).url).pathname.split("/")[1])
  const foreign = await personal.gateway([
    call("linear-personal.get_project", { query: "proj-eng-launch" }),
    call("linear-personal.list_issues", { team: eng.id, project: "proj-eng-launch" }),
  ])
  for (const result of foreign) assert.equal(result.content[0].text, FAILED)
  // A gateway registered for one alias never serves another alias's tools.
  const [crossed] = await personal.gateway([call(`${alias}.list_teams`, {})])
  assert.equal(crossed.content[0].text, "Tool unavailable. Search this profile for allowed reads.")
  assert.equal(work.calls().length, 1)
  assert.match(skill, /require the exact origin `https:\/\/linear\.app`/)
  assert.match(skill, /The workspace segment must match the user's chosen slug exactly\. Reject any other link before extracting an identifier or calling `get_issue`/)
  assert.match(skill, /its `url` starts with `https:\/\/linear\.app\/<workspace>\/`\. A different workspace slug means the profile is signed in to another workspace: stop/)
  assert.match(skill, /Never reuse an alias for another workspace/)
  assert.match(skill, /Never switch to another profile, alias, workspace or account without the user/)
})

test("the Linear skill stands alone from the Productlane skill", () => {
  const productlane = readFileSync("plugins/everyplace/skills/productlane-thread/SKILL.md", "utf8")
  assert.doesNotMatch(skill, /productlane/i)
  assert.doesNotMatch(productlane, /linear-reads|mcp\.linear\.app/)
  assert.match(skill, /Executor is out of scope/)
})
