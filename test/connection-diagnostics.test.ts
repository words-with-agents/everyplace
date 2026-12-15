import assert from "node:assert/strict"
import { test } from "node:test"
import { checkToolListFile } from "../app/utils/connection-diagnostics.ts"

const tool = (name: string, extra: object = {}) => ({ name, description: `Reads ${name} records from the workspace.`, inputSchema: { type: "object" }, ...extra })
const saved = (value: unknown) => new Blob([JSON.stringify(value)])

test("a saved tools/list produces a local report with findings for each client", async () => {
  const fetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error("the check must not reach the network") }
  try {
    const response = { jsonrpc: "2.0", id: 1, result: { tools: [tool("search"), tool("a".repeat(130))] }, calls: [{ name: "search", result: { content: [] } }] }
    const report = await checkToolListFile(saved(response), "Docs")
    assert.equal(report.toolCount, 2)
    assert.equal(report.clients.find(client => client.id === "claude-code")?.label, "Claude Code")
    const error = report.diagnostics.find(d => d.severity === "error" && d.clients.includes("claude-code"))
    assert.ok(error)
    assert.equal(error.code, "MCP0005")
    assert.ok(error.fix)
    assert.equal(report.matrix.tools[1]?.clients["claude-code"]?.status, "error")
    assert.equal(report.answers.length, 0)
  } finally {
    globalThis.fetch = fetch
  }
})

test("name checks include the selected connection's prefix", async () => {
  const file = saved({ tools: [tool("a".repeat(117))] })
  // Claude Code accepts mcp__Docs__<117 characters> at its 128-character limit.
  const short = await checkToolListFile(file, "Docs")
  const long = await checkToolListFile(file, "Atlas")
  assert.equal(short.matrix.tools[0]?.clients["claude-code"]?.status, "ok")
  assert.equal(long.matrix.tools[0]?.clients["claude-code"]?.status, "error")
})

test("a clean tool list reports no errors, and bad files explain what to choose", async () => {
  const clean = await checkToolListFile(saved({ tools: [tool("search", { title: "Search", annotations: { title: "Search", readOnlyHint: true } })] }))
  assert.equal(clean.diagnostics.some(d => d.severity === "error"), false)
  await assert.rejects(checkToolListFile(new Blob(["{"])), /not JSON/)
  await assert.rejects(checkToolListFile(saved({ items: [] })), /tools array/)
  await assert.rejects(checkToolListFile(new Blob(["é".repeat(1024 ** 2 + 1)])), /under 2 MB/)
})
