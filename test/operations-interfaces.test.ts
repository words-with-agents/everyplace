import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { createCli } from "whocalls/cli"
import { checkInterfaces, mcpSurface } from "whocalls/check"
// @ts-expect-error plain ESM without types
import { gatewayTools } from "../cli/src/gateway.mjs"
// @ts-expect-error plain ESM without types
import { operationsServer, registry } from "../cli/src/operations.mjs"
// @ts-expect-error plain ESM without types
import { serveTools } from "../cli/src/mcp-stdio.mjs"

// The tools the gateway serves beside the operations: each reaches no operation and says why.
async function servedTools(app: object) {
  const input = new PassThrough()
  const output = new PassThrough()
  const served = serveTools(input, output, "everyplace-test", gatewayTools(true), undefined, operationsServer(app))
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n")
  await served
  output.end()
  const [line] = (await output.toArray()).join("").split("\n")
  return JSON.parse(line!).result.tools as { name: string }[]
}

test("the CLI and the served MCP tools reach every operation once, and nothing else", async () => {
  const grants = new Set(["local-usage", "workflows", "decisions", "report-limitations", "fleet-limitations", "teleproxy-usage", "claude-fallback", "manage-claude-fallback"])
  const app = { grants, upload: async () => ({}) }
  const cli = createCli(registry, { context: () => ({ app }) })
  const gateway = new Set(gatewayTools(true).map(({ name }: { name: string }) => name))
  const mcp = mcpSurface(registry, await servedTools(app) as never).map(entry =>
    gateway.has(entry.id) ? { id: entry.id, only: "a gateway tool over the connected services, not a local operation" } : entry)
  assert.equal(gateway.size, mcp.filter(entry => "only" in entry).length)
  const { problems } = checkInterfaces(registry, { cli: cli.surface(), mcp })
  assert.deepEqual(problems, [])
})
