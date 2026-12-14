import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"

type Schema = {
  type?: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean
  enum?: unknown[]; items?: Schema; minLength?: number; maxLength?: number; maxItems?: number
}
type Tool = { name: string; inputSchema: Schema; annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } }
type Call = { path: string; input: Record<string, unknown> }

// Tool definitions from Cloudflare's API MCP server in direct mode, pinned in the fixture's `source`.
const fixture: { tools: Tool[] } = JSON.parse(readFileSync("test/fixtures/cloudflare-mcp-tools.json", "utf8"))
const tools = new Map(fixture.tools.map(tool => [tool.name, tool]))
const skill = readFileSync("plugins/everyplace/skills/cloudflare-reads/SKILL.md", "utf8")
const grantBlock = skill.match(/```sh grant\n([\s\S]*?)```/)![1]!
const granted = [...grantBlock.matchAll(/--allow cloudflare\.(\S+)/g)].map(match => match[1]!)
const examples: Call[] = [...skill.matchAll(/```json call\n([\s\S]*?)```/g)].map(match => JSON.parse(match[1]!))
const BROAD = ["d1_query", "d1_raw", "o11y_telemetry_query", "analytics_sql_accounts_get"]

// The subset of JSON Schema the pinned input schemas use. `format` is not checked, so placeholders pass.
function violations(schema: Schema, value: unknown, at = "input"): string[] {
  if (schema.enum && !schema.enum.includes(value)) return [`${at} is not one of ${schema.enum.join(", ")}`]
  if (schema.type === "string") {
    if (typeof value !== "string") return [`${at} is not a string`]
    if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return [`${at} has the wrong length`]
    return []
  }
  if (schema.type === "integer") return Number.isInteger(value) ? [] : [`${at} is not an integer`]
  if (schema.type === "array") {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? Infinity)) return [`${at} is not a short enough array`]
    return value.flatMap((item, index) => violations(schema.items ?? {}, item, `${at}[${index}]`))
  }
  if (schema.type !== "object") return []
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [`${at} is not an object`]
  const record = value as Record<string, unknown>
  const properties = schema.properties ?? {}
  return [
    ...(schema.required ?? []).filter(key => !(key in record)).map(key => `${at}.${key} is missing`),
    ...Object.keys(record).filter(key => !(key in properties) && schema.additionalProperties === false).map(key => `${at}.${key} is unknown`),
    ...Object.entries(record).flatMap(([key, item]) => properties[key] ? violations(properties[key], item, `${at}.${key}`) : []),
  ]
}

test("the grant names only tools Cloudflare marks read-only and leaves broad queries out", () => {
  assert.deepEqual(granted.toSorted(), [
    "accounts_get", "builds_get", "builds_list", "builds_logs", "d1_get", "d1_list", "d1_studio",
    "o11y_issues_list", "o11y_issues_occurrences", "whoami",
  ])
  for (const name of granted) {
    const tool = tools.get(name)
    assert.ok(tool, name)
    assert.equal(tool.annotations.readOnlyHint, true, name)
    assert.notEqual(tool.annotations.destructiveHint, true, name)
  }
  for (const name of BROAD) assert.ok(!granted.includes(name), name)
  // Analytics Engine SQL is marked read-only, so only the grant keeps it out.
  assert.equal(tools.get("analytics_sql_accounts_get")?.annotations.readOnlyHint, true)
  assert.doesNotMatch(grantBlock, /codemode|executor|execute/i)
})

test("every example is a granted read whose input matches Cloudflare's schema", () => {
  assert.deepEqual([...new Set(examples.map(({ path }) => path))].sort(), granted.map(name => `cloudflare.${name}`).sort())
  for (const name of granted) assert.ok(examples.some(example => example.path === `cloudflare.${name}`), `no example for ${name}`)
  for (const { path, input } of examples) {
    const name = path.replace(/^cloudflare\./, "")
    assert.ok(granted.includes(name), path)
    assert.deepEqual(violations(tools.get(name)!.inputSchema, input), [], path)
  }
})

test("every account-scoped example names the account chosen at the start", () => {
  for (const { path, input } of examples) {
    if (path === "cloudflare.whoami") continue
    const account = path === "cloudflare.d1_studio" ? input.account_id : (input.path as Record<string, unknown>).account_id
    assert.equal(account, "<account id>", path)
  }
  assert.match(skill, /Never choose an account yourself/)
  assert.match(skill, /Never leave it out/)
  assert.match(skill, /`account:<id>`, which must equal the chosen ID/)
  assert.match(skill, /Its `name` must match the one the user gave/)
})

test("Builds uses a confirmed script tag and a user-owned token", () => {
  const build = examples.find(example => example.path === "cloudflare.builds_list")!
  assert.equal((build.input.path as Record<string, unknown>).external_script_id, "<script tag>")
  assert.match(skill, /If the tag cannot be confirmed, stop without calling Builds/)
  assert.match(skill, /an account-owned token can be used for errors or D1, but not Builds/)
})

test("D1 examples are single bounded reads through d1_studio", () => {
  const queries = examples.filter(example => example.path === "cloudflare.d1_studio")
  assert.ok(queries.some(({ input }) => input.sql === undefined), "lists tables without SQL")
  for (const { input } of queries) {
    assert.equal(input.steps, undefined)
    if (input.sql === undefined) continue
    const sql = String(input.sql)
    assert.match(sql, /^(SELECT|WITH)\b/i)
    assert.doesNotMatch(sql, /;|\*(?!\))/)
    assert.ok(Number(sql.match(/\bLIMIT (\d+)$/i)?.[1]) <= 20, sql)
  }
  assert.match(skill, /`LIMIT 20` or less/)
  assert.match(skill, /sessions, tokens, OAuth grants, passkeys, verification codes, API keys or email addresses/)
})

// A Codex app server that lists the pinned Cloudflare tools and records each call it receives.
function gateway(t: TestContext, responses: Record<string, object> = {}, origin = "https://mcp.cloudflare.com") {
  const home = mkdtempSync(join(tmpdir(), "cloudflare-reads-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const server = {
    name: "cloudflare", httpOrigin: origin, runtimeStatus: "connected", authStatus: "oAuth",
    environmentId: "scope", tools: Object.fromEntries(fixture.tools.map(tool => [tool.name, tool])),
  }
  writeFileSync(join(home, "codex"), `#!${process.execPath}
const server = ${JSON.stringify(server)}
const responses = ${JSON.stringify(responses)}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialized") return
  let result = {}
  if (method === "thread/start") result = { thread: { id: "ephemeral" } }
  else if (method === "mcpServerStatus/list") result = { data: [server] }
  else if (method === "mcpServer/tool/call") {
    require("node:fs").appendFileSync("calls", JSON.stringify({ tool: params.tool, arguments: params.arguments }) + "\\n")
    result = responses[params.tool] || { content: [{ type: "text", text: JSON.stringify({ result: [] }) }] }
  }
  console.log(JSON.stringify({ id, result }))
})
`, { mode: 0o700 })
  const run = async (requests: object[], allowed: string[]) => {
    const input = Readable.from(requests.map((request, id) => JSON.stringify({ jsonrpc: "2.0", id, ...request }) + "\n"))
    const output = new PassThrough()
    let text = ""
    output.on("data", chunk => text += chunk)
    const flags = ["--codex-home", home, ...allowed.flatMap(name => ["--allow", `cloudflare.${name}`])]
    assert.equal(await main(["gateway", ...flags], { env: { PATH: home }, input, output }), 0)
    return text.trim().split("\n").map(line => JSON.parse(line))
  }
  const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { run, calls }
}

const request = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })

test("the gateway serves the granted reads and refuses broad queries even when allowed", async t => {
  const { run, calls } = gateway(t)
  const d1 = examples.find(example => example.input.sql)!
  const [search, read, refused] = await run([
    request("search", {}),
    request("call", d1),
    request("call", { path: "cloudflare.d1_query", input: { path: { account_id: "<account id>", database_id: "<database id>" }, body: { sql: "DELETE FROM workspace" } } }),
  ], [...granted, "d1_query", "d1_raw", "o11y_telemetry_query"])
  const paths = JSON.parse(search.result.content[0].text).map((tool: { path: string }) => tool.path.replace(/^cloudflare\./, ""))
  assert.deepEqual(paths.toSorted(), granted.toSorted())
  assert.equal(read.result.isError, undefined)
  assert.equal(refused.result.isError, true)
  assert.match(refused.result.content[0].text, /Tool unavailable/)
  assert.deepEqual(calls(), [{ tool: "d1_studio", arguments: d1.input }])
})

const accountId = "a".repeat(32)
const database = { id: "00000000-0000-4000-8000-000000000001", name: "example", accountId }
const d1Input = { account_id: accountId, database_id: database.id }
const toolResult = (data: object) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data })
const queryOutcome = (column: string, rows: string[][]) => ({ kind: "rows", columns: [column], rows })

test("the full catalog documents the identity and Builds read permissions", () => {
  assert.match(skill, /User Details Read and Account Settings Read/)
  assert.match(skill, /Workers CI Read for Builds/)
})

test("the small catalog grant reads D1 without giving the client Code Mode or discovery tools", async t => {
  assert.match(skill, /one account with Account Settings Read and D1 Read/)
  const setup = skill.match(/```sh d1\n([\s\S]*?)```/)![1]!
  assert.match(setup, /--url https:\/\/mcp\.cloudflare\.com\/mcp --bearer-token-env-var CLOUDFLARE_READ_TOKEN/)
  const names = [...setup.matchAll(/--allow (\S+)/g)].map(match => match[1]!)
  assert.deepEqual(names, ["cloudflare.whoami", "cloudflare.d1_studio"])
  const identity = { id: `account:${accountId}` }
  const response = { database, tables: [{ name: "workspace" }] }
  const { run } = gateway(t, { whoami: toolResult(identity), d1_studio: toolResult(response) })
  const [list, whoami, d1, denied] = await run([
    request("search", {}),
    request("call", { path: "cloudflare.whoami", input: {} }),
    request("call", { path: "cloudflare.d1_studio", input: d1Input }),
    request("call", { path: "cloudflare.d1_list", input: {} }),
  ], names.map(name => name.slice("cloudflare.".length)))
  assert.deepEqual(JSON.parse(list.result.content[0].text).map((tool: { path: string }) => tool.path), names)
  assert.deepEqual(whoami.result.structuredContent, identity)
  assert.equal(d1.result.isError, undefined)
  const safe = { ...response, database: { id: database.id, name: database.name } }
  assert.deepEqual(d1.result.structuredContent, safe)
  assert.deepEqual(JSON.parse(d1.result.content[0].text), safe)
  assert.equal(denied.result.isError, true)
})

test("the gateway still withholds sensitive D1 rows, mismatched account metadata and other providers", async t => {
  for (const [label, result, origin] of [
    ["secret row", toolResult({ database, rows: [{ password: "not-a-real-password" }] }), undefined],
    ["account ID row", toolResult({ database, rows: [{ accountId }] }), undefined],
    ["answer column", toolResult({ database, answer: { outcome: queryOutcome("password", [["example-value"]]) } }), undefined],
    ["step column outside the preview", toolResult({ database, steps: [{ outcome: queryOutcome("accountId", [
      ...Array.from({ length: 20 }, () => [""]), [accountId],
    ]) }] }), undefined],
    ["wrong account", toolResult({ database: { ...database, accountId: "b".repeat(32) } }), undefined],
    ["other provider", toolResult({ database }), "https://example.com"],
  ] as const) {
    const { run } = gateway(t, { d1_studio: result }, origin)
    const [read] = await run([request("call", { path: "cloudflare.d1_studio", input: d1Input })], ["d1_studio"])
    assert.equal(read.result.isError, true, label)
    assert.match(read.result.content[0].text, /potentially sensitive data/, label)
  }
})

test("the gateway bounds D1 text but retains the screened structured results", async t => {
  const rows = [["x".repeat(400)], ...Array.from({ length: 20 }, (_, index) => [`example-${index}`])]
  const answer = { outcome: queryOutcome("name", rows) }
  const { run } = gateway(t, { d1_studio: toolResult({ database, answer, steps: [answer] }) })
  const [read] = await run([request("call", { path: "cloudflare.d1_studio", input: d1Input })], ["d1_studio"])
  assert.equal(read.result.isError, undefined)
  const preview = JSON.parse(read.result.content[0].text)
  assert.deepEqual(read.result.structuredContent.answer.outcome.rows, rows)
  assert.deepEqual(read.result.structuredContent.steps[0].outcome.rows, rows)
  for (const { outcome } of [preview.answer, ...preview.steps]) {
    assert.deepEqual(outcome.columns, ["name"])
    assert.equal(outcome.rows.length, 20)
    assert.ok(outcome.rows[0][0].length <= 300)
    assert.deepEqual(outcome.rows.slice(1), rows.slice(1, 20))
  }
})
