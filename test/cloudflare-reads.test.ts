import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { describe, test, type TestContext } from "node:test"
// @ts-expect-error plain JavaScript package
import { main } from "../cli/src/main.mjs"
import { one, value } from "./gateway-script.ts"

const fixture: { tools: { name: string }[] } = JSON.parse(readFileSync("test/fixtures/cloudflare-mcp-tools.json", "utf8"))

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
    return text.trim().split("\n").map(line => JSON.parse(line)).sort((a, b) => a.id - b.id)
  }
  const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  return { run, calls }
}

const request = (name: string, args: object) => ({ method: "tools/call", params: { name, arguments: args } })

describe("cloudflare-reads", { concurrency: 6 }, () => {
test("the gateway serves the granted reads and refuses broad queries even when allowed", async t => {
  const { run, calls } = gateway(t)
  const granted = ["whoami", "d1_list", "d1_studio"]
  const d1 = { path: "cloudflare.d1_studio", input: { ...d1Input, title: "Workspaces", sql: "SELECT id FROM workspace LIMIT 20" } }
  const [search, read, refused] = await run([
    request("search", {}),
    request("execute", one(d1.path, d1.input)),
    request("execute", one("cloudflare.d1_query", { path: { account_id: "<account id>", database_id: "<database id>" }, body: { sql: "DELETE FROM workspace" } })),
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

test("the gateway limits D1 discovery to the two granted tools", async t => {
  const names = ["cloudflare.whoami", "cloudflare.d1_studio"]
  const identity = { id: `account:${accountId}` }
  const response = { database, tables: [{ name: "workspace" }] }
  const { run } = gateway(t, { whoami: toolResult(identity), d1_studio: toolResult(response) })
  const [list, whoami, d1, denied] = await run([
    request("search", {}),
    request("execute", one("cloudflare.whoami")),
    request("execute", one("cloudflare.d1_studio", d1Input)),
    request("execute", one("cloudflare.d1_list")),
  ], names.map(name => name.slice("cloudflare.".length)))
  assert.deepEqual(JSON.parse(list.result.content[0].text).map((tool: { path: string }) => tool.path), names)
  assert.deepEqual(value(whoami.result).structuredContent, identity)
  assert.equal(d1.result.isError, undefined)
  const safe = { ...response, database: { id: database.id, name: database.name } }
  assert.deepEqual(value(d1.result).structuredContent, safe)
  assert.deepEqual(JSON.parse(value(d1.result).content[0].text), safe)
  assert.equal(denied.result.isError, true)
})

test("the gateway still withholds sensitive D1 rows, mismatched account metadata and other providers", async t => {
  for (const [label, result, origin] of [
    ["secret row", toolResult({ database, rows: [{ password: "not-a-real-password" }] }), undefined],
    ["answer column", toolResult({ database, answer: { outcome: queryOutcome("password", [["example-value"]]) } }), undefined],
    ["step column outside the preview", toolResult({ database, steps: [{ outcome: queryOutcome("password", [
      ...Array.from({ length: 20 }, () => [""]), ["example-value"],
    ]) }] }), undefined],
    ["wrong account", toolResult({ database: { ...database, accountId: "b".repeat(32) }, answer: { outcome: queryOutcome("password", [["example-value"]]) } }), undefined],
    ["text alone", { content: [{ type: "text", text: JSON.stringify({ database, outcome: queryOutcome("password", [["example-value"]]) }) }] }, undefined],
    ["other provider", toolResult({ database }), "https://example.com"],
    ["other provider column", toolResult({ database, answer: { outcome: queryOutcome("password", [["example-value"]]) } }), "https://example.com"],
  ] as const) {
    const { run } = gateway(t, { d1_studio: result }, origin)
    const [read] = await run([request("execute", one("cloudflare.d1_studio", d1Input))], ["d1_studio"])
    assert.equal(read.result.isError, true, label)
    assert.match(read.result.content[0].text, /potentially sensitive data/, label)
  }
})

test("the gateway bounds D1 text but retains the screened structured results", async t => {
  const rows = [["x".repeat(400)], ...Array.from({ length: 20 }, (_, index) => [`example-${index}`])]
  const answer = { outcome: queryOutcome("name", rows) }
  const { run } = gateway(t, { d1_studio: toolResult({ database, answer, steps: [answer] }) })
  const [read] = await run([request("execute", one("cloudflare.d1_studio", d1Input))], ["d1_studio"])
  assert.equal(read.result.isError, undefined)
  const preview = JSON.parse(value(read.result).content[0].text)
  assert.deepEqual(value(read.result).structuredContent.answer.outcome.rows, rows)
  assert.deepEqual(value(read.result).structuredContent.steps[0].outcome.rows, rows)
  for (const { outcome } of [preview.answer, ...preview.steps]) {
    assert.deepEqual(outcome.columns, ["name"])
    assert.equal(outcome.rows.length, 20)
    assert.ok(outcome.rows[0][0].length <= 300)
    assert.deepEqual(outcome.rows.slice(1), rows.slice(1, 20))
  }
})

test("D1 outcome redaction catches camelCase and secret column names while allowing clean wide tables", async t => {
  for (const [column, value] of [
    ["apiKey", "example-key-value"],
    ["api_key", "example-key-value"],
    ["api-key", "example-key-value"],
    ["token", "example-token-value"],
    ["accessToken", "example-token-value"],
    ["refresh_token", "example-token-value"],
    ["client_secret", "example-secret-value"],
    ["user-token", "example-token-value"],
    ["secret", "example-secret-value"],
    ["passwd", "example-passwd-value"],
  ] as const) {
    const outcome = { kind: "rows", columns: ["id", column, "name"], rows: [["1", "", "ok"], ["2", value, "ok"]] }
    const { run } = gateway(t, { d1_studio: toolResult({ database, answer: { outcome } }) })
    const [read] = await run([request("execute", one("cloudflare.d1_studio", d1Input))], ["d1_studio"])
    assert.equal(read.result.isError, true, column)
    assert.match(read.result.content[0].text, /potentially sensitive data/, column)
  }

  for (const column of ["accountId", "account_id"]) {
    const { run } = gateway(t, { d1_studio: toolResult({ database, answer: { outcome: queryOutcome(column, [[accountId]]) } }) })
    const [read] = await run([request("execute", one("cloudflare.d1_studio", d1Input))], ["d1_studio"])
    assert.deepEqual(value(read.result).structuredContent.answer.outcome.rows, [[accountId]], column)
  }

  const columns = Array.from({ length: 15 }, (_, index) => `col_${index}`)
  const rows = Array.from({ length: 200 }, (_, row) => columns.map((_, col) => `row-${row}-col-${col}`))
  const { run } = gateway(t, { d1_studio: toolResult({ database, answer: { outcome: { kind: "rows", columns, rows } } }) })
  const [clean] = await run([request("execute", one("cloudflare.d1_studio", d1Input))], ["d1_studio"])
  assert.equal(clean.result.isError, undefined)
  assert.equal(value(clean.result).structuredContent.answer.outcome.rows.length, 200)
})
})
