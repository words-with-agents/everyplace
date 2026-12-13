import assert from "node:assert/strict"
import { test } from "node:test"
import { checkToolListFile, MAX_TOOL_LIST_BYTES } from "../app/utils/connection-diagnostics.ts"

const tool = (name: string, extra: object = {}) => ({ name, description: `Reads ${name} records from the workspace.`, inputSchema: { type: "object" }, ...extra })

test("a saved tools/list is checked offline with is-mcp-ok, worst finding first", async () => {
  const fetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error("the check must not reach the network") }
  try {
    const response = { jsonrpc: "2.0", id: 1, result: { tools: [tool("search"), tool("a".repeat(130))] } }
    const result = await checkToolListFile(JSON.stringify(response), "Docs")
    assert.equal(result.tools, 2)
    assert.ok(result.rows.length > 0)
    const order = { error: 0, warn: 1, info: 2 }
    assert.deepEqual(result.rows.map(row => order[row.severity]), result.rows.map(row => order[row.severity]).toSorted())
    assert.equal(result.rows[0]!.severity, "error")
    assert.match(result.rows[0]!.docs, /^https:\/\/ismcpok\.dev\/docs\/reference\/mcp#mcp\d{4}$/)
    assert.ok(result.rows[0]!.clients.includes("Claude Code"))
    assert.equal(result.counts.error, result.rows.filter(row => row.severity === "error").length)
  } finally {
    globalThis.fetch = fetch
  }
})

test("a clean tool list reports no errors, and bad files explain what to choose", async () => {
  const clean = await checkToolListFile(JSON.stringify({ tools: [tool("search", { title: "Search", annotations: { title: "Search", readOnlyHint: true } })] }))
  assert.equal(clean.counts.error, 0)
  await assert.rejects(checkToolListFile("{"), /not JSON/)
  await assert.rejects(checkToolListFile(JSON.stringify({ items: [] })), /tools array/)
  await assert.rejects(checkToolListFile(" ".repeat(MAX_TOOL_LIST_BYTES + 1)), /under 2 MB/)
})
