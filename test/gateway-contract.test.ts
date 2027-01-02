// The contract for code mode first in the gateway: `search` and `execute` with a script are the
// only reads, `write` and `skills` stay. Each case is one test named `contract N`. This file has
// its own fake Codex app server and request helper, so rewrites of the other gateway tests cannot
// change what it pins. Every gateway here runs without --code.
import assert from "node:assert/strict"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

type Reply = { result?: any; error?: { code: number; message: string } }

const REFUSAL = "describe, call and execute with calls were removed. search returns each tool's input schema. "
  + "Read with execute and a script, for example: return await call(\"server.tool\", {}). No calls were made."
const WATCH_ALONE = "Read the Drop watch prompt in a script of its own. No reads were made."
const NETLIFY_ONLY = "Only the configured Netlify lists are available."
const sized = (length: number) =>
  `The script returned ${length} characters; the limit is 65536. Return a part, such as text.slice(0, 60000), or filter.`
const WRITE_HINT = "Find the path with search: its entry has the input schema and the exact match fields."
// QuickJS-ng's own words for these errors; the contract pins only the line in front of them.
const NULL_PAGE = "TypeError: cannot read property 'page' of null"
const NO_NAME = "SyntaxError: variable name expected"

// Upstream tools. Endpoints appear only in requests and fake server state, never in an expected reply.
const docsEndpoint = "https://docs.example/mcp"
const notesEndpoint = "https://notes.example/mcp"
const publicDocs = "https://vitehub.dev/mcp"
const watchUrl = "https://drop.example/api/watch?key=" + "a".repeat(90)
const pageInput = { type: "object", properties: { page: { type: "string", description: "Page name" } }, required: ["page"] }
const pageOutput = { type: "object", properties: { page: { type: "string" } }, required: ["page"] }
const listInput = { type: "object", properties: { query: { type: "string" } } }
const summaryInput = { type: "object", properties: { id: { type: "string" } } }
const saveInput = { type: "object", properties: { project: { type: "string" }, page: { type: "string" } }, required: ["project"] }
const noteInput = (n: number) => ({ type: "object", properties: { [`field${n}`]: { type: "string" } } })
const readOnly = { readOnlyHint: true, destructiveHint: false }
const pageTool = { name: "get-page", description: "Read a document page", inputSchema: pageInput, outputSchema: pageOutput,
  annotations: { ...readOnly, title: "Get page" }, _meta: { origin: "private" } }
const docs = { name: "docs", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://docs.example", httpUrl: docsEndpoint,
  environmentId: "scope", tools: {
    "get-page": pageTool,
    "list-pages": { name: "list-pages", description: "List document pages", inputSchema: listInput, annotations: readOnly },
    summary: { name: "summary", description: "Summarize a document", inputSchema: summaryInput, annotations: readOnly,
      outputSchema: { type: "object", description: "token=private-schema-value" } },
    save: { name: "save", description: "Save a document draft", inputSchema: saveInput, annotations: { readOnlyHint: false, destructiveHint: false } },
  } }
const notes = { name: "notes", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://notes.example", httpUrl: notesEndpoint,
  environmentId: "scope", tools: {
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`note-${i + 1}`,
      { name: `note-${i + 1}`, description: `Read memo ${i + 1}`, inputSchema: noteInput(i + 1), annotations: readOnly }])),
    save: { name: "save", description: "Save a memo draft", inputSchema: saveInput, annotations: { readOnlyHint: false, destructiveHint: false } },
  } }
const watchInputSchema = { type: "object", properties: Object.fromEntries(["drops", "from", "harness"].map(field => [field, { type: "string" }])) }
const drop = { name: "reviews", serverInfo: { name: "drop" }, runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://drop.example",
  environmentId: "scope", tools: { get_watch_prompt: { name: "get_watch_prompt", description: "Get the Drop watch prompt",
    inputSchema: watchInputSchema, annotations: readOnly } } }
const teams = [{ id: "team-1", slug: "example-team" }]
const projects = [{ id: "site-1", name: "example-site" }]
const netlify = { name: "netlify-work", runtimeStatus: "connected", authStatus: "oAuth", httpOrigin: "https://mcp.netlify.com",
  httpUrl: "https://mcp.netlify.com/mcp", environmentId: "scope", tools: Object.fromEntries(
    ["netlify-team-services-reader", "netlify-project-services-reader", "netlify-user-services-reader"].map(name =>
      [name, { name, description: `${name} operations`, inputSchema: { type: "object" }, annotations: readOnly }])) }
const publicTool = { ...pageTool, annotations: readOnly }
const publicServers = [
  { name: "my-docs", runtimeStatus: "connected", authStatus: "unsupported", httpOrigin: "https://vitehub.dev", httpUrl: publicDocs,
    environmentId: "scope", tools: { "get-page": publicTool } },
  { name: "local", runtimeStatus: "connected", authStatus: "unsupported", httpOrigin: null, httpUrl: null,
    environmentId: "scope", tools: { "get-page": publicTool } },
]

// A Codex app server: servers come from servers.json in CODEX_HOME, config/read from profile.json,
// every thread start is counted in `starts` and every tool call is logged to `calls`.
const codex = `#!${process.execPath}
const fs = require("node:fs")
const home = process.env.CODEX_HOME
const file = name => home + "/" + name
if (process.argv[2] === "mcp") {
  fs.writeFileSync(file("listed"), "")
  return console.log("[]")
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "config/read") {
    result = { config: fs.existsSync(file("profile.json")) ? JSON.parse(fs.readFileSync(file("profile.json"), "utf8")) : {} }
  } else if (method === "thread/start") {
    fs.appendFileSync(file("starts"), "1")
    result = { thread: { id: "ephemeral" } }
  } else if (method === "mcpServerStatus/list") {
    const servers = JSON.parse(fs.readFileSync(file("servers.json"), "utf8"))
    result = { data: params.serverName ? servers.filter(server => server.name === params.serverName) : servers }
  } else if (method === "mcpServer/tool/call") {
    const args = params.arguments
    fs.appendFileSync(file("calls"), JSON.stringify([params.server + "." + params.tool, args]) + "\\n")
    if (params.tool === "get_watch_prompt") {
      const url = ${JSON.stringify(watchUrl)}
      const link = args.harness === "foreign" ? url.replace("drop.example", "other.example") : url
      const extra = args.harness === "secret" ? "token=private-document-value" : args.harness === "duplicate" ? url : "Keep safe."
      result = { content: [{ type: "text", text: "Watch URL for what you named: " + link + "\\n" + extra }], isError: args.harness === "fail", _meta: "private" }
    } else if (args.selectSchema) {
      const list = args.selectSchema.operation === "get-teams" ? ${JSON.stringify(teams)} : ${JSON.stringify(projects)}
      result = { content: [{ type: "text", text: JSON.stringify(list) }] }
    } else {
      const page = String(args.page)
      result = { content: [{ type: "text", text: page }], structuredContent: { page }, isError: page === "fail", _meta: "private" }
    }
  }
  console.log(JSON.stringify({ id, result }))
})
`

function fixture(t: TestContext, servers: object[] = [docs, notes, drop, netlify]) {
  const home = mkdtempSync(join(tmpdir(), "gateway-contract-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { PATH: home, CODEX_HOME: "/wrong", EVERYPLACE_TEST_HOME: home, EVERYPLACE_HOME: join(home, "data") }
  writeFileSync(join(home, "codex"), codex, { mode: 0o700 })
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n')
  writeFileSync(join(home, "servers.json"), JSON.stringify(servers))
  const log = join(home, "calls")
  // `allowedUrl` is the one URL a reply may carry: the watch subscription from the Drop connection's own origin.
  async function run(requests: object[], flags: string[], allowedUrl?: string): Promise<Reply[]> {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    assert.equal(await main(["gateway", "--codex-home", home, ...flags], { env, input, output }), 0)
    assert.doesNotMatch(allowedUrl ? text.replaceAll(allowedUrl, "") : text, /private|ephemeral|https?:/)
    const replies = text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
    assert.equal(replies.length, requests.length)
    return replies
  }
  return {
    home, env, run,
    calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
    starts: () => existsSync(join(home, "starts")) ? readFileSync(join(home, "starts"), "utf8").length : 0,
    grant: (grants: object) => {
      const file = join(home, "writes.json")
      writeFileSync(file, JSON.stringify(grants))
      return file
    },
  }
}

const call = (name: string, args?: unknown) => ({ method: "tools/call", params: { name, arguments: args } })
const script = (code: string, endpoints?: object) => call("execute", { code, ...endpoints && { endpoints } })
const failure = (text: string) => ({ isError: true, content: [{ type: "text", text }] })
const value = (text: string) => ({ content: [{ type: "text", text }] })
const allow = (...paths: string[]) => paths.flatMap(path => ["--allow", path])
const page = "docs.get-page"
const watchPath = "reviews.get_watch_prompt"
const watchInput = { drops: "fixture", from: "anyone" }
const watchText = `Watch URL for what you named: ${watchUrl}\nKeep safe.`
const read = (name: string) => `await call("${page}", { page: "${name}" })`
const docsGrant = { endpoint: docsEndpoint, match: { project: "demo" } }
const notesGrant = { endpoint: notesEndpoint, match: { project: "memos" } }

describe("gateway-contract", { concurrency: 6 }, () => {
test("contract 1: tools are search and execute, plus write and skills when granted", async t => {
  const { home, run, grant, starts } = fixture(t)
  const manifest = join(home, ".everyplace-manifest.json")
  writeFileSync(manifest, JSON.stringify({ files: {} }))
  const [plain] = await run([{ method: "tools/list" }], allow(page))
  const [full] = await run([{ method: "tools/list" }],
    [...allow(page), "--writes-from", grant({ "docs.save": docsGrant }), "--skills-from", manifest])
  const names = (reply: Reply) => reply.result.tools.map((tool: { name: string }) => tool.name).sort()
  assert.deepEqual(names(plain), ["execute", "search"])
  assert.deepEqual(names(full), ["execute", "search", "skills", "write"])
  for (const reply of [plain, full]) {
    const execute = reply.result.tools.find((tool: { name: string }) => tool.name === "execute")
    assert.deepEqual(Object.keys(execute.inputSchema.properties), ["code", "endpoints"])
    assert.deepEqual(execute.inputSchema.required, ["code"])
    assert.equal(execute.annotations.readOnlyHint, true)
  }
  const write = full.result.tools.find((tool: { name: string }) => tool.name === "write")
  assert.equal(write.annotations.readOnlyHint, false)
  assert.ok(write.description.includes(WRITE_HINT), write.description)
  assert.doesNotMatch(write.description, /describe/)
  assert.equal(starts(), 0)
})

test("contract 2: describe, call and execute with calls are refused before anything else", async t => {
  const { run, calls, starts } = fixture(t)
  const pageRead = { path: page, input: { page: "one" } }
  const replies = await run([
    call("describe", { path: page }), call("describe", { path: "other.read" }), call("describe"), call("describe", { path: 1, junk: true }),
    call("describe", []),
    call("call", pageRead), call("call", { path: "other.read", input: {} }), call("call", { ...pageRead, input: [] }), call("call", { bogus: 1 }),
    call("execute", { calls: [pageRead] }), call("execute", { calls: "x" }), call("execute", { calls: [pageRead], code: `return ${read("one")}` }),
    call("execute", { calls: Array(11).fill(pageRead) }),
  ], allow(page))
  for (const reply of replies) assert.deepEqual(reply.result, failure(REFUSAL))
  assert.deepEqual(calls(), [])
  assert.equal(starts(), 0)
})

test("contract 3: gateway and status reject --code and the usage text no longer names it", async t => {
  const { home, env } = fixture(t)
  await assert.rejects(main(["gateway", "--codex-home", home, ...allow(page), "--code"], { env, input: Readable.from([]), output: new PassThrough() }))
  await assert.rejects(main(["status", "--code"], { env, log: () => {} }))
  const lines: string[] = []
  await main(["--help"], { env, log: (line: string) => lines.push(line) })
  assert.match(lines.join("\n"), /everyplace gateway/)
  assert.doesNotMatch(lines.join("\n"), /--code\b/)
})

test("contract 4: a search query returns each tool's input schema and declared output schema", async t => {
  const { run, calls } = fixture(t)
  const [found] = await run([call("search", { query: "document" })], allow(page, "docs.list-pages", "docs.summary"))
  assert.deepEqual(JSON.parse(found.result.content[0].text), [
    { path: page, description: "Read a document page", inputSchema: pageInput, outputSchema: pageOutput },
    { path: "docs.list-pages", description: "List document pages", inputSchema: listInput },
    // Its output schema fails the secret screen, so only the input schema is returned.
    { path: "docs.summary", description: "Summarize a document", inputSchema: summaryInput },
  ])
  assert.deepEqual(calls(), [])
})

test("contract 5: schemas on the first eight entries that fit, and write entries always carry method and match", async t => {
  const { run, grant, calls } = fixture(t)
  const note = (n: number, schema = true) =>
    ({ path: `notes.note-${n}`, description: `Read memo ${n}`, ...schema && { inputSchema: noteInput(n) } })
  const reads = (count: number) => Array.from({ length: count }, (_, i) => `notes.note-${i + 1}`)
  const [eight] = await run([call("search", {})], allow(...reads(8)))
  const [nine, nineMatches] = await run([call("search", {}), call("search", { query: "memo" })], allow(...reads(9)))
  const writes = ["--writes-from", grant({ "notes.save": notesGrant })]
  const [all, matches] = await run([call("search", {}), call("search", { query: "memo" })], [...allow(...reads(9)), ...writes])
  const [few] = await run([call("search", {})], [...allow(...reads(1)), ...writes])
  const entries = (reply: Reply) => JSON.parse(reply.result.content[0].text)
  const save = { path: "notes.save", description: "Save a memo draft", method: "write", match: notesGrant.match }
  const first8 = Array.from({ length: 8 }, (_, i) => note(i + 1))
  assert.deepEqual(entries(eight), first8)
  assert.deepEqual(entries(nine), Array.from({ length: 9 }, (_, i) => note(i + 1, false)))
  assert.deepEqual(entries(nineMatches), [...first8, note(9, false)])
  assert.deepEqual(entries(all), [...Array.from({ length: 9 }, (_, i) => note(i + 1, false)), save])
  assert.deepEqual(entries(matches), [...first8, note(9, false), save])
  assert.deepEqual(entries(few), [note(1), { ...save, inputSchema: saveInput }])
  assert.deepEqual(calls(), [])
})

test("contract 6: a prepared first search returns schemas without Codex, and a tampered schema falls back to live", async t => {
  const { home, env, run, starts, calls } = fixture(t, publicServers)
  const entry = join(home, "tools.mjs")
  writeFileSync(entry, "")
  writeFileSync(join(home, "config.toml"), `[mcp_servers.my-docs]\nurl = "${publicDocs}"\n[mcp_servers.local]\ncommand = "node"\nargs = [${JSON.stringify(entry)}]\n`)
  writeFileSync(join(home, "profile.json"), JSON.stringify({ mcp_oauth_credentials_store: "auto", mcp_servers: {
    "my-docs": { url: publicDocs }, local: { command: "node", args: [entry] }, other: { command: "other" },
  } }))
  const flags = allow("my-docs.get-page", "local.get-page")
  assert.equal(await main(["gateway", "prepare", "--codex-home", home, ...flags], { env }), 0)
  assert.equal(starts(), 1)
  const expected = ["my-docs.get-page", "local.get-page"].map(path =>
    ({ path, description: "Read a document page", inputSchema: pageInput, outputSchema: pageOutput }))
  const [prepared] = await run([call("search", {})], flags)
  assert.deepEqual(JSON.parse(prepared.result.content[0].text), expected)
  assert.equal(starts(), 1)
  const directory = join(env.EVERYPLACE_HOME, "gateway-search")
  const index = join(directory, readdirSync(directory)[0]!)
  const saved = readFileSync(index, "utf8")
  assert.ok(saved.includes("Page name"))
  writeFileSync(index, saved.replace("Page name", "Other name"))
  const [live] = await run([call("search", {})], flags)
  assert.deepEqual(JSON.parse(live.result.content[0].text), expected)
  assert.equal(starts(), 2)
  assert.deepEqual(calls(), [])
})

test("contract 7: a one-line script returns the read's content and structured content", async t => {
  const { run, calls } = fixture(t)
  const [reply] = await run([script(`return ${read("one")}`)], allow(page))
  assert.deepEqual(Object.keys(reply.result ?? {}), ["content"])
  assert.equal(reply.result.content.length, 1)
  assert.deepEqual(JSON.parse(reply.result.content[0].text), { content: [{ type: "text", text: "one" }], structuredContent: { page: "one" } })
  assert.deepEqual(calls(), [[page, { page: "one" }]])
})

test("contract 8: script errors name the line the client wrote", async t => {
  const { run, calls } = fixture(t)
  const replies = await run([
    // (a) a straight script
    script(`const first = ${read("one")}\nconst missing = null\nreturn missing.page`),
    // (b) after two awaits
    script(`const a = ${read("one")}\nconst b = ${read("two")}\nconst pages = [a, b]\nconst names = pages.map(p => p.structuredContent.page)\nconst missing = null\nreturn missing.page`),
    // (c) inside a sync callback, whose first line is line 2
    script(`const first = ${read("one")}\nreturn [first.structuredContent, null].map(item => {\n  return item.page\n})`),
    // (d) a thrown Error
    script(`const first = ${read("one")}\nconst name = first.structuredContent.page\nthrow new Error("stop at " + name)`),
    script(`const first = ${read("one")}\nconst ok = 1\nconst = 2`),
    script(`const first = ${read("one")}\nlet count = 0\nif (first.structuredContent.page === "two") count = 5\nlet label = "none"\n`
      + `if (first.structuredContent.page === "two") label = "two"\nelse label = "other"\nlet total = 0\nfor (const n of [1, 2, 3]) total += n\nreturn [count, label, total]`),
    script(`"use strict"\nconst first = ${read("one")}\nreturn [first.structuredContent.page, (function () { return this === undefined })()]`),
    script(`const first = ${read("thrown")}\nthrow new Error(["tok", "en=", first.structuredContent.page, "-document-value"].join(""))`),
  ], allow(page))
  assert.deepEqual(replies.map(reply => reply.result), [
    failure(`Script error at line 3: ${NULL_PAGE}`),
    failure(`Script error at line 6: ${NULL_PAGE}`),
    failure(`Script error at line 3: ${NULL_PAGE}`),
    failure("Script error at line 3: Error: stop at one"),
    failure(`Script error at line 3: ${NO_NAME}`),
    value('[0,"other",6]'),
    value('["one",true]'),
    failure("Stopped before returning potentially sensitive data."),
  ])
  assert.deepEqual(calls().map(([, input]) => input.page).sort(), ["one", "one", "one", "one", "one", "one", "thrown", "two"])
})

test("contract 9: a script may return 65,536 characters and a longer value gets a sized error", async t => {
  const { run } = fixture(t)
  const [fits, over] = await run([
    script(`const first = ${read("x")}\nreturn first.structuredContent.page.repeat(65_534)`),
    script(`const first = ${read("x")}\nreturn first.structuredContent.page.repeat(65_535)`),
  ], allow(page))
  assert.deepEqual(fits.result, value(JSON.stringify("x".repeat(65_534))))
  assert.deepEqual(over.result, failure(sized(65_537)))
})

test("contract 10: the Drop watch prompt is read by a script of its own", async t => {
  const { run, calls } = fixture(t)
  const flags = allow(page, watchPath)
  const [alone] = await run([script(`return await call("${watchPath}", ${JSON.stringify(watchInput)})`)], flags, watchUrl)
  assert.deepEqual(alone.result, value(watchText))
  assert.deepEqual(calls(), [[watchPath, watchInput]])
  const [mixed, named, computed] = await run([
    script(`const first = ${read("one")}\nreturn await call("${watchPath}", ${JSON.stringify(watchInput)})`),
    script(`// "${page}"\nreturn await call("${watchPath}", ${JSON.stringify(watchInput)})`),
    script(`// "${page}"\nreturn await call("reviews." + "get_watch_prompt", ${JSON.stringify(watchInput)})`),
  ], flags)
  assert.deepEqual(mixed.result, failure(WATCH_ALONE))
  assert.deepEqual(named.result, failure(WATCH_ALONE))
  assert.equal(computed.result?.isError, true)
  assert.equal(calls().length, 1)
  const unsafe = await run(["foreign", "secret", "duplicate", "fail"].map(harness =>
    script(`return await call("${watchPath}", ${JSON.stringify({ ...watchInput, harness })})`)), flags)
  for (const reply of unsafe) assert.equal(reply.result?.isError, true)
  assert.deepEqual(calls().slice(1).map(([path, input]) => [path, input.harness]).sort((a, b) => a[1].localeCompare(b[1])),
    [[watchPath, "duplicate"], [watchPath, "fail"], [watchPath, "foreign"], [watchPath, "secret"]])
})

test("contract 11: a --netlify-team gateway reads both lists in one script and nothing else", async t => {
  const { run, calls } = fixture(t)
  const flags = ["--netlify-team", "netlify-work:example-team"]
  const teamsPath = "netlify-work.netlify-team-services-reader"
  const projectsPath = "netlify-work.netlify-project-services-reader"
  const teamsInput = { selectSchema: { operation: "get-teams" } }
  const projectsInput = { selectSchema: { operation: "get-projects", params: { teamSlug: "example-team" } } }
  const list = (path: string, input: object) => `JSON.parse((await call("${path}", ${JSON.stringify(input)})).content[0].text)`
  const [both] = await run([script(`const teams = ${list(teamsPath, teamsInput)}\nconst projects = ${list(projectsPath, projectsInput)}\nreturn { teams, projects }`)], flags)
  assert.deepEqual(both.result, value(JSON.stringify({ teams, projects })))
  assert.deepEqual(calls(), [[teamsPath, teamsInput], [projectsPath, projectsInput]])
  const blocked = [
    [teamsPath, { selectSchema: { operation: "get-team-env-vars", params: { teamId: "team-1" } } }],
    [teamsPath, { selectSchema: { operation: "get-team" } }],
    [teamsPath, {}],
    [projectsPath, { selectSchema: { operation: "get-projects" } }],
    [projectsPath, { selectSchema: { operation: "get-projects", params: { teamSlug: "other" } } }],
    [projectsPath, { ...projectsInput, extra: true }],
  ] as const
  const replies = await run([
    ...blocked.map(([path, input]) => script(`return await call("${path}", ${JSON.stringify(input)})`)),
    script(`const teams = ${list(teamsPath, teamsInput)}\nreturn await call("${projectsPath}", ${JSON.stringify(blocked[4][1])})`),
  ], flags)
  for (const reply of replies) assert.deepEqual(reply.result, failure(NETLIFY_ONLY))
  assert.deepEqual(calls().slice(2), [[teamsPath, teamsInput]])
  await assert.rejects(run([], [...flags, ...allow("netlify-work.netlify-user-services-reader")]), { message: "Use --netlify-team without other grants." })
})

test("contract 12: an endpoint mismatch stops before any read and a script cannot write", async t => {
  const { run, grant, calls } = fixture(t)
  const two = `const pages = await call("docs.list-pages", { query: "x" })\nreturn ${read("one")}`
  const [pinned, other, otherFirst] = await run([
    script(`return (${read("pinned")}).structuredContent.page`, { [page]: docsEndpoint }),
    script(`return ${read("never")}`, { [page]: "https://other.example/mcp" }),
    script(two, { [page]: "https://other.example/mcp" }),
  ], allow(page, "docs.list-pages"))
  assert.deepEqual(pinned.result, value('"pinned"'))
  for (const reply of [other, otherFirst]) assert.equal(reply.result?.isError, true)
  assert.deepEqual(calls(), [[page, { page: "pinned" }]])
  const save = `return await call("docs.save", { project: "demo", page: "written" })`
  const written = await run([script(save), script(`// "${page}"\n${save}`)],
    [...allow(page), "--writes-from", grant({ "docs.save": docsGrant })])
  for (const reply of written) assert.deepEqual(reply.result, failure("Use write for a granted change and execute for reads."))
  assert.equal(calls().length, 1)
})

test("contract 13: a refused describe is recorded as a skipped everyplace step", async t => {
  const { run, calls } = fixture(t)
  const [refused] = await run([call("describe", { path: page })], [...allow(page), "--collect-workflows"])
  assert.deepEqual(refused.result, failure(REFUSAL))
  const [report] = await run([call("get_workflows", {})], [...allow(page), "--workflows"])
  const rows = JSON.parse(report.result.content[0].text).rows
    .filter((row: { server: string; tool: string }) => row.server === "everyplace" && row.tool === "describe")
  const sum = (field: string) => rows.reduce((total: number, row: Record<string, number>) => total + row[field]!, 0)
  assert.deepEqual({ skipped: sum("skipped"), attempts: sum("attempts") }, { skipped: 1, attempts: 0 })
  assert.deepEqual(calls(), [])
})

test("contract 14: a search over many tools stays small, lists every match and completes an exact path", async t => {
  const long = (n: number) => `Read record ${n} 🗂️ ${"in full ".repeat(40)}\n\n${"More detail. ".repeat(400)}`
  const big = (n: number) => ({ type: "object", properties: { [`field${n}`]: { type: "string", description: "x".repeat(n === 2 ? 30_000 : 2_000) } } })
  const names = Array.from({ length: 600 }, (_, i) => `record-${i + 1}`)
  const records = { ...notes, name: "records", tools: {
    ...Object.fromEntries(names.map((name, i) => [name, { name, description: long(i + 1), inputSchema: big(i + 1), annotations: readOnly }])),
    save: { ...notes.tools.save, description: "Save a record draft" },
  } }
  const { run, grant, calls } = fixture(t, [records])
  const replies = await run([call("search", {}), call("search", { query: "record" }), call("search", { query: "records.record-2" })],
    [...allow(...names.map(name => `records.${name}`)), "--writes-from", grant({ "records.save": notesGrant })])
  const [all, found, exact] = replies.map(reply => JSON.parse(reply.result!.content[0].text))
  const complete = (n: number) => ({ path: `records.record-${n}`, description: long(n), inputSchema: big(n) })
  const paths = [...names.map(name => `records.${name}`), "records.save"]
  for (const [index, entries] of [all, found].entries()) {
    assert.ok(replies[index]!.result.content[0].text.length < 60_000, `${replies[index]!.result.content[0].text.length} characters`)
    assert.deepEqual(entries.map((entry: { path: string }) => entry.path), paths)
    // Past the described entries only the path is left, and a write still says what it needs.
    assert.deepEqual(entries.slice(50), [...paths.slice(50, -1).map(path => ({ path })),
      { path: "records.save", method: "write", match: notesGrant.match }])
    const { description, ...rest } = entries[49]
    assert.deepEqual(rest, { path: paths[49] })
    assert.match(description, /^Read record 50 🗂️ [^\n]{100,150}…$/u)
  }
  // The second match is too large for what is left, so it is shortened and the ones after it still fit.
  assert.deepEqual([0, 1, 2, 3, 4].map(index => Object.hasOwn(found[index], "inputSchema")), [true, false, true, true, false])
  assert.deepEqual(found[0], complete(1))
  assert.ok(all.every((entry: object) => !Object.hasOwn(entry, "inputSchema")))
  assert.deepEqual(exact[0], complete(2))
  assert.deepEqual(calls(), [])
})

test("warm searches discard schemas on a profile change and remove revoked paths", async t => {
  const { home, env, calls } = fixture(t)
  const grants = join(home, "grants.json")
  const save = (reads: string[]) => writeFileSync(grants, JSON.stringify({ version: 1, reads }), { mode: 0o600 })
  save([page])
  const input = new PassThrough()
  const output = new PassThrough()
  const gateway = main(["gateway", "--codex-home", home, "--grants-from", grants], { env, input, output })
  t.after(async () => {
    input.end()
    await gateway
  })
  async function send(request: object) {
    const reply = once(output, "data")
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, ...request }) + "\n")
    return JSON.parse((await reply)[0].toString()).result
  }
  const search = async (query?: string) => JSON.parse((await send(call("search", { query }))).content[0].text)
  assert.deepEqual((await search())[0].inputSchema, pageInput)
  assert.deepEqual((await search(page))[0].inputSchema, pageInput)
  const cached = await send(call("search"))
  assert.match(cached.content[1]?.text ?? "", /cached/i)
  writeFileSync(join(home, "servers.json"), JSON.stringify([{ ...docs, tools: { "get-page": { ...pageTool, inputSchema: listInput } } }]))
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "file"\n[mcp_servers.docs]\nurl = "https://new.example/mcp"\n')
  assert.deepEqual((await search())[0].inputSchema, listInput)
  assert.deepEqual((await search(page))[0].inputSchema, listInput)
  save([])
  assert.deepEqual(await search(page), [])
  assert.deepEqual(await search(), [])
  assert.equal((await send(script(read("revoked")))).isError, true)
  assert.deepEqual(calls(), [])
})

test("search isolates an unreadable page and a failed second page from healthy tools", async t => {
  const { home, run } = fixture(t)
  writeFileSync(join(home, "codex"), `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "fixture" } })
  if (method !== "mcpServerStatus/list") return send({})
  if (params.serverName === "bad") return send({ data: [null] })
  if (params.cursor) return console.log(JSON.stringify({ id, error: { code: -32603, message: "private" } }))
  const data = [{ ...${JSON.stringify(docs)}, name: params.serverName }]
  send({ data, nextCursor: params.serverName === "lost" ? "more" : null })
})
`)
  const [found, bad, lost] = await run([call("search"), script('return await call("bad.get-page")'), script('return await call("lost.get-page")')],
    allow(page, "bad.get-page", "lost.get-page"))
  assert.equal(found.result.isError, undefined)
  assert.deepEqual(JSON.parse(found.result.content[0].text).map((entry: any) => entry.path), [page])
  assert.match(found.result.content[1].text, /bad.*lost/)
  assert.match(bad.result.content[0].text, /^Connector bad /)
  assert.match(lost.result.content[0].text, /^Connector lost /)
})

test("a tool with an unreadable description does not hide the others", async t => {
  const names = Array.from({ length: 9 }, (_, i) => `tool-${i}`)
  const tools = Object.fromEntries(names.map((name, i) => [name, { ...pageTool, name, description: i === 8 ? null : "Read a page" }]))
  const { run } = fixture(t, [{ ...docs, tools }])
  const paths = names.map(name => `docs.${name}`)
  const [all] = await run([call("search")], allow(...paths))
  assert.equal(all.result.isError, undefined)
  assert.deepEqual(JSON.parse(all.result.content[0].text).map((entry: any) => entry.path).sort(), paths)
})

test("live setup hints need no second listing and keep the sign-in note for other queries", async t => {
  const { home, env, run } = fixture(t, [docs, { ...notes, authStatus: "notLoggedIn" }])
  env.CODEX_HOME = home
  const store = join(env.EVERYPLACE_HOME, "workspace")
  mkdirSync(store, { recursive: true })
  writeFileSync(join(store, "connections.json"), JSON.stringify([{ name: "notes", url: notesEndpoint }]))
  writeFileSync(join(home, "config.toml"), `[mcp_servers.notes]\nurl = "${notesEndpoint}"\n`)
  // Wait for the live search to populate the cache before querying it.
  const [all, , match] = await run([call("search"), { method: "ping" }, call("search", { query: "document" })],
    allow(page, "notes.note-1"))
  assert.equal(JSON.parse(all.result.content[0].text)[1].setup.missing, "sign-in")
  assert.match(match.result.content[1].text, /notes \(is not signed in/)
  assert.match(match.result.content[2].text, /cached/i)
  assert.equal(existsSync(join(home, "listed")), false)
})

function delayedSearch(t: TestContext, authStatus = "oAuth", follow: string[] = []) {
  const { home, env } = fixture(t)
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
const rl = require("node:readline").createInterface({ input: process.stdin })
rl.on("close", () => process.exit())
rl.on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "fixture" } })
  if (method !== "mcpServerStatus/list") return send({})
  const name = params.serverName
  fs.appendFileSync("asked", name + "\\n")
  if (name === "notes") return setTimeout(() => send({ data: [${JSON.stringify({ ...notes, authStatus })}] }), 500)
  send({ data: [${JSON.stringify({ ...docs, authStatus })}] })
})
`)
  const grants = join(home, "grants.json")
  writeFileSync(grants, JSON.stringify({ version: 1, follow: Object.fromEntries(follow.map(name => [name, name === "docs" ? docsEndpoint : notesEndpoint])) }), { mode: 0o600 })
  const named = [page, "notes.note-1"].filter(path => !follow.includes(path.split(".")[0]))
  const input = new PassThrough()
  const output = new PassThrough()
  const done = main(["gateway", "--codex-home", home, ...allow(...named), ...follow.length ? ["--grants-from", grants] : []], { env, input, output })
  t.after(async () => {
    input.end()
    await done
  })
  let id = 0
  async function search(query: string) {
    const reply = once(output, "data")
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, ...call("search", { query }) }) + "\n")
    return JSON.parse((await reply)[0].toString()).result
  }
  return { home, search }
}

test("blank search waits for every connection to finish listing tools", async t => {
  const { search } = delayedSearch(t)
  const result = await search("   ")
  assert.deepEqual(JSON.parse(result.content[0].text).map((entry: { path: string }) => entry.path), [page, "notes.note-1"])
})

test("word search can return a match while a different connection is still listing tools", async t => {
  const { home, search } = delayedSearch(t)
  const first = await search("document")
  assert.equal(JSON.parse(first.content[0].text)[0].path, page)
  assert.match(first.content[1]?.text ?? "", /notes.*loading/)
  const later = await search("memo")
  assert.deepEqual(JSON.parse(later.content[0].text)[0].inputSchema, noteInput(1))
  assert.equal(readFileSync(join(home, "asked"), "utf8").split("\n").filter(name => name === "notes").length, 1)
})

test("following one server leaves a first search waiting only for what it needs", async t => {
  for (const follow of ["docs", "notes"]) await t.test(`following ${follow}`, async t => {
    const word = await delayedSearch(t, "oAuth", [follow]).search("document")
    assert.doesNotMatch(JSON.stringify(word.content), /address changed/)
    assert.equal(JSON.parse(word.content[0].text)[0].path, page)
    assert.match(word.content[1]?.text ?? "", /notes.*loading/, "the slow server was not waited for")
    const { home, search } = delayedSearch(t, "oAuth", [follow])
    assert.deepEqual(JSON.parse((await search(page)).content[0].text).map((entry: { path: string }) => entry.path), [page])
    assert.equal(readFileSync(join(home, "asked"), "utf8"), "docs\n", "an exact path asks its own server only")
  })
})

test("auto storage reuses completed background discovery for unsupported auth", async t => {
  const { home, search } = delayedSearch(t, "unsupported")
  writeFileSync(join(home, "config.toml"), 'mcp_oauth_credentials_store = "auto"\n')
  const first = await search("read")
  assert.match(first.content[1]?.text ?? "", /notes.*loading/)
  await new Promise(resolve => setTimeout(resolve, 600))
  const later = await search("read")
  assert.deepEqual(JSON.parse(later.content[0].text).map((entry: { path: string }) => entry.path).sort(), [page, "notes.note-1"])
  assert.deepEqual(readFileSync(join(home, "asked"), "utf8").trim().split("\n").sort(), ["docs", "notes"])
})

test("a profile or grant change during discovery invalidates the reply and the next search", async t => {
  const { home, env } = fixture(t)
  const grants = join(home, "grants.json")
  writeFileSync(grants, JSON.stringify({ version: 1, reads: [page] }), { mode: 0o600 })
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const fs = require("node:fs")
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  if (method === "initialized") return
  const send = result => console.log(JSON.stringify({ id, result }))
  if (method === "thread/start") return send({ thread: { id: "fixture" } })
  if (method !== "mcpServerStatus/list") return send({})
  const docs = ${JSON.stringify(docs)}
  if (!fs.existsSync(".credentials.json")) fs.writeFileSync(".credentials.json", "{}")
  else {
    docs.tools["get-page"].inputSchema = ${JSON.stringify(listInput)}
    if (fs.existsSync("revoke")) fs.writeFileSync("grants.json", JSON.stringify({ version: 1, reads: [] }))
  }
  send({ data: [docs] })
})
`)
  const input = new PassThrough()
  const output = new PassThrough()
  const done = main(["gateway", "--codex-home", home, "--grants-from", grants], { env, input, output })
  t.after(async () => {
    input.end()
    await done
  })
  let id = 0
  async function search() {
    const reply = once(output, "data")
    input.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, ...call("search") }) + "\n")
    return JSON.parse((await reply)[0].toString()).result
  }
  assert.equal((await search()).isError, true)
  assert.deepEqual(JSON.parse((await search()).content[0].text)[0].inputSchema, listInput)
  writeFileSync(join(home, "revoke"), "")
  writeFileSync(join(home, "config.toml"), "# changed\n")
  assert.equal((await search()).isError, true)
  assert.deepEqual(JSON.parse((await search()).content[0].text), [])
})
})
