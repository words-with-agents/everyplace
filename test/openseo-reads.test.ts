import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
import * as v from "valibot"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

// Input schemas and annotations of OpenSEO's MCP tools at every-app/open-seo e00d5d6a1d
// (src/server/mcp/tools). Strict objects so a renamed or misspelled field in the skill fails here.
const projectId = v.pipe(v.string(), v.minLength(1))
const int = (min: number, max?: number) => v.pipe(v.number(), v.integer(), v.minValue(min), ...(max === undefined ? [] : [v.maxValue(max)]))
const uuid = v.pipe(v.string(), v.uuid())
const Inputs: Record<string, v.GenericSchema> = {
  list_projects: v.strictObject({ domain: v.optional(v.pipe(v.string(), v.minLength(1))) }),
  list_reports: v.strictObject({ projectId, limit: v.optional(int(1, 50)), offset: v.optional(int(0)) }),
  get_report: v.strictObject({ projectId, reportId: v.pipe(v.string(), v.minLength(1)), includeHtml: v.optional(v.boolean()) }),
  list_saved_keywords: v.strictObject({
    projectId, search: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    tags: v.optional(v.pipe(v.array(v.string()), v.maxLength(20))), limit: v.optional(v.picklist([50, 100, 250])),
  }),
  get_rank_tracker: v.strictObject({ projectId, trackerId: v.optional(uuid), offset: v.optional(int(0)), limit: v.optional(int(1, 1000)) }),
  get_rank_history: v.strictObject({
    projectId, trackerId: uuid, device: v.optional(v.picklist(["desktop", "mobile"])), runs: v.optional(int(1, 26)),
    trackingKeywordId: v.optional(uuid), offset: v.optional(int(0)), limit: v.optional(int(1, 500)),
  }),
}
const read = { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
const ANNOTATIONS: Record<string, object> = {
  list_projects: read, list_reports: read, get_report: read, list_saved_keywords: read, get_rank_tracker: read, get_rank_history: read,
  get_project_context: read,
  // whoami sets up billing on a new hosted account's first call, so OpenSEO does not mark it read-only.
  whoami: { readOnlyHint: false, idempotentHint: true, openWorldHint: false, destructiveHint: false },
  research_keywords: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
  run_rank_tracker: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
  run_site_audit: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
  scrape_page: { readOnlyHint: false, openWorldHint: true, destructiveHint: false },
  save_report: { readOnlyHint: false, openWorldHint: true, destructiveHint: true },
  delete_report: { readOnlyHint: false, openWorldHint: true, destructiveHint: true },
}
const alias = "openseo-acme"
const READS = ["list_projects", "list_reports", "get_report", "list_saved_keywords", "get_rank_tracker", "get_rank_history"].map(name => `${alias}.${name}`)

const skill = readFileSync("plugins/everyplace/skills/openseo-reads/SKILL.md", "utf8")
const blocks = (tag: string) => [...skill.matchAll(new RegExp("```" + tag + "\\n([\\s\\S]*?)```", "g"))].map(match => match[1]!)
const examples = blocks("json call").map(text => JSON.parse(text) as { path: string, input: Record<string, unknown> })
const allowed = [...blocks("sh gateway")[0]!.matchAll(/--allow "([^"]+)"/g)].map(match => match[1]!.replace("${server}", alias))

const tracker = "6f1c9a52-3b8e-4d7a-9c1e-2a5b7d9e0f13"
type Org = { projects: { id: string, name: string, domain: string }[] }
const acme: Org = { projects: [{ id: "proj_acme", name: "Acme", domain: "example.com" }, { id: "proj_blog", name: "Blog", domain: "blog.example.com" }] }
const other: Org = { projects: [{ id: "proj_other", name: "Other", domain: "other.example.com" }] }
type Live = { runtimeStatus: string, authStatus: string }
const connected: Live = { runtimeStatus: "connected", authStatus: "oAuth" }

// A Codex profile with one OpenSEO registration. The app-server answers like OpenSEO's hosted MCP:
// a credential reaches only its organization's projects, and project-scoped tools answer NOT_FOUND otherwise.
function profile(t: TestContext, org: Org, live = connected, server = alias, workspaceSynced = true) {
  const home = mkdtempSync(join(tmpdir(), "openseo-reads-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const data = join(home, "everyplace-data")
  const syncWorkspace = (names = ["OpenSEO"]) => {
    mkdirSync(join(data, "workspace"), { recursive: true })
    writeFileSync(join(data, "workspace", "connections.json"), JSON.stringify(names.map(name => ({ name, url: "https://app.openseo.so/mcp" }))))
  }
  if (workspaceSynced) syncWorkspace()
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const assert = require("node:assert/strict")
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(home)})
const server = ${JSON.stringify(server)}
const org = ${JSON.stringify(org)}
const live = ${JSON.stringify(live)}
if (process.argv.slice(2).join(" ") === "mcp list --json") {
  console.log(JSON.stringify([{ name: server, enabled: true, transport: { type: "streamable_http", url: "https://app.openseo.so/mcp" } }]))
  process.exit(0)
}
const connected = live.runtimeStatus === "connected"
const tools = connected ? Object.fromEntries(Object.entries(${JSON.stringify(ANNOTATIONS)}).map(([name, annotations]) =>
  [name, { name, description: "OpenSEO " + name, inputSchema: { type: "object" }, annotations }])) : {}
const fail = text => ({ content: [{ type: "text", text }], isError: true })
const answer = value => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value })
function handle(tool, input) {
  if (tool === "list_projects") return answer({ projects: org.projects.filter(p => !input.domain || p.domain === input.domain) })
  if (!org.projects.some(p => p.id === input.projectId)) return fail("NOT_FOUND")
  if (tool === "list_reports") return answer({ reports: [{ id: "rep_1", title: "SEO audit", summary: "Fix titles" }], totalCount: 1, rowCount: 1, remaining: 0 })
  if (tool === "get_report") return input.reportId === "rep_1"
    ? answer({ report: { id: "rep_1", title: "SEO audit", summary: "Fix titles", shareUrl: null, ...(input.includeHtml ? { html: "<html></html>" } : {}) } })
    : fail("NOT_FOUND")
  if (tool === "list_saved_keywords") return answer({ rows: [{ id: "kw_1", keyword: "acme widgets", searchVolume: 880, tags: [] }], totalCount: 1, tags: [] })
  if (tool === "get_rank_tracker") return answer({ configs: [{ id: ${JSON.stringify(tracker)}, domain: "example.com" }] })
  if (tool === "get_rank_history") return answer({ trackerId: input.trackerId, domain: "example.com", device: "desktop",
    runs: [{ runId: "run_1", checkedAt: "2026-12-01T00:00:00Z" }],
    rows: [{ trackingKeywordId: "kw_t1", keyword: "acme widgets", pinned: false, history: [{ runId: "run_1", checkedAt: "2026-12-01T00:00:00Z", position: 4, checked: true }] }],
    totalCount: 1, offset: 0, limit: input.limit ?? 100, nextOffset: null })
  fs.appendFileSync("spent", tool + "\\n")
  return answer({ ok: true })
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [{ name: server, ...live, httpUrl: "https://app.openseo.so/mcp",
    httpOrigin: "https://app.openseo.so", environmentId: "local", tools }] }
  else if (method === "mcpServer/tool/call") {
    assert.equal(params.server, server)
    fs.appendFileSync("calls", JSON.stringify({ tool: params.tool, input: params.arguments }) + "\\n")
    result = handle(params.tool, params.arguments)
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const lines = (file: string) => existsSync(join(home, file)) ? readFileSync(join(home, file), "utf8").trim().split("\n") : []
  const env = { PATH: home, CODEX_HOME: home, EVERYPLACE_HOME: data }
  const gateway = async (requests: object[], allow = allowed) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    const flags = ["--codex-home", home, ...allow.flatMap(path => ["--allow", path])]
    assert.equal(await main(["gateway", ...flags], { env: { PATH: home, CODEX_HOME: "/wrong" }, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line).result)
  }
  const checkRows = async () => {
    const out: string[] = []
    await main(["connections", "check", "--json"], { env, log: (line: string) => out.push(line) })
    return JSON.parse(out.join("\n")).connections.filter((row: { server: string }) => row.server === alias)
  }
  return {
    gateway, check: async () => (await checkRows())[0], checkRows, syncWorkspace,
    calls: () => lines("calls").map(line => JSON.parse(line) as { tool: string, input: Record<string, unknown> }),
    spent: () => lines("spent"),
  }
}
const tool = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })
const parsed = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]!.text)
const unavailable = { isError: true, content: [{ type: "text", text: "Tool unavailable. Search this profile for allowed reads." }] }

test("the skill's examples match OpenSEO's tool inputs, stay bounded and scope every read to the checked project", () => {
  assert.deepEqual(allowed, READS)
  assert.doesNotMatch(blocks("sh gateway")[0]!, /whoami/)
  assert.deepEqual(examples.map(call => call.path), [
    "list_projects", "list_reports", "get_report", "list_saved_keywords", "get_rank_tracker", "get_rank_history",
  ].map(name => `${alias}.${name}`))
  assert.equal(blocks("json execute").length, 0)
  for (const { path, input } of examples) {
    const name = path.slice(alias.length + 1)
    v.parse(Inputs[name]!, input)
    if (name !== "list_projects") assert.equal(input.projectId, "proj_acme", path)
    assert.equal(input.includeHtml, undefined, path)
    if (typeof input.limit === "number") assert.ok(input.limit <= 50, path)
  }
  assert.equal(v.safeParse(Inputs.list_reports!, {}).success, false)
  assert.equal(v.safeParse(Inputs.get_rank_history!, { projectId: "proj_acme", trackerId: "tr_1" }).success, false)
})

test("the skill's examples run through the gateway and read only the checked project, spending nothing", async t => {
  const { gateway, calls, spent } = profile(t, acme)
  const [search, ...results] = await gateway([tool("search", {}), ...examples.map(call => tool("call", call))])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS)
  for (const result of results) assert.equal(result.isError, undefined, JSON.stringify(result))
  const [projects, reports, report, keywords, trackers, history] = results.map(parsed)
  assert.deepEqual(projects.projects.map((p: { id: string }) => p.id), ["proj_acme"])
  assert.equal(reports.reports[0].id, "rep_1")
  assert.equal(report.report.html, undefined)
  assert.equal(keywords.rows[0].keyword, "acme widgets")
  assert.equal(trackers.configs[0].id, tracker)
  assert.equal(history.rows[0].history[0].position, 4)
  assert.deepEqual(calls().slice(1).map(({ input }) => input.projectId), Array(5).fill("proj_acme"))
  assert.deepEqual(spent(), [])
})

test("whoami, paid research, audits, scraping and writes stay out of the gateway even when allowed", async t => {
  const { gateway, calls, spent } = profile(t, acme)
  const extra = ["whoami", "research_keywords", "run_rank_tracker", "run_site_audit", "scrape_page", "save_report", "delete_report"].map(name => `${alias}.${name}`)
  const [search, ...refused] = await gateway([
    tool("search", {}),
    ...extra.map(path => tool("call", { path, input: { projectId: "proj_acme" } })),
    tool("execute", { calls: [{ path: `${alias}.list_reports`, input: { projectId: "proj_acme" } }, { path: `${alias}.save_report`, input: { projectId: "proj_acme" } }] }),
  ], [...allowed, ...extra])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS)
  for (const result of refused) assert.deepEqual(result, unavailable)
  assert.deepEqual(calls(), [])
  assert.deepEqual(spent(), [])
})

test("the connection check requires synced workspace data even with the OpenSEO profile configured", async t => {
  const { check, syncWorkspace, calls } = profile(t, acme, connected, alias, false)
  await assert.rejects(check, { message: "Cannot read connections.json. Sync this workspace first." })
  syncWorkspace()
  assert.equal((await check()).status, "discovered")
  assert.deepEqual(calls(), [])
})

test("workspace entries sharing a URL can describe the same healthy gateway alias", async t => {
  const { checkRows, syncWorkspace, gateway, calls } = profile(t, acme)
  const names = ["OpenSEO Acme", "OpenSEO Other"]
  syncWorkspace(names)
  const rows = await checkRows()
  assert.deepEqual(rows.map(({ name }: { name: string }) => name), names)
  assert.deepEqual(rows.map(({ status, auth, executor }: { status: string, auth: string, executor: boolean }) => [status, auth, executor]), [
    ["discovered", "oAuth", false], ["discovered", "oAuth", false],
  ])
  const [search] = await gateway([tool("search", {})])
  assert.deepEqual(parsed(search).map((entry: { path: string }) => entry.path), READS)
  assert.deepEqual(calls(), [])
})

test("an access denial, a missing sign-in and a missing registration are told apart before any read", async t => {
  const denied = profile(t, acme, { runtimeStatus: "failed", authStatus: "oAuth" })
  const signedOut = profile(t, acme, { runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn" })
  const elsewhere = profile(t, acme, connected, "openseo-other")
  assert.equal((await denied.check()).status, "failed")
  assert.equal((await signedOut.check()).status, "login-required")
  assert.equal(await elsewhere.check(), undefined)
  for (const { gateway, calls } of [denied, signedOut, elsewhere]) {
    const [search, call] = await gateway([tool("search", {}), tool("call", examples[0]!)])
    assert.deepEqual(parsed(search), [])
    assert.deepEqual(call, unavailable)
    assert.deepEqual(calls(), [])
  }
  const ready = await profile(t, acme).check()
  assert.deepEqual([ready.status, ready.auth, ready.executor], ["discovered", "oAuth", false])
})

test("a credential bound to another organization fails the project check and stops a batch", async t => {
  const { gateway, calls, spent } = profile(t, other)
  const [projects, report, batch] = await gateway([
    tool("call", examples[0]!),
    tool("call", examples[2]!),
    tool("execute", { calls: [examples[1]!, examples[3]!] }),
  ])
  assert.deepEqual(parsed(projects).projects, [])
  assert.equal(report.content[0].text, "Read 1 failed. No further calls were made.")
  assert.equal(batch.content[0].text, "Read 1 failed. No further calls were made.")
  assert.deepEqual(calls().map(call => call.tool), ["list_projects", "get_report", "list_reports"])
  assert.deepEqual(spent(), [])
})
