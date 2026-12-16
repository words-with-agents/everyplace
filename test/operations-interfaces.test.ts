import assert from "node:assert/strict"
import { test } from "node:test"
import { createCli } from "whocalls/cli"
import { checkInterfaces, mcpSurface } from "whocalls/check"
// @ts-expect-error plain ESM without types
import { operationsServer, registry } from "../cli/src/operations.mjs"

// The gateway's own tools reach no operation; each says why.
const gatewayOnly = ["search", "describe", "call", "execute", "skills", "write"]
  .map(id => ({ id, only: "a gateway tool over the connected services, not a local operation" }))

test("the CLI and the stdio server serve every operation once, and nothing else", async () => {
  const grants = new Set(["local-usage", "workflows", "decisions", "report-limitations", "fleet-limitations", "teleproxy-usage"])
  const app = { grants, upload: async () => ({}) }
  const cli = createCli(registry, { context: () => ({ app }) })
  const { operations } = operationsServer(app)
  const { result } = await operations.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  const { problems } = checkInterfaces(registry, {
    cli: cli.surface(),
    mcp: [...mcpSurface(registry, result.tools), ...gatewayOnly],
  })
  // The report fields come from @vite-hub/mcp's feedback tool, which describes none of them.
  assert.deepEqual(problems.filter(({ operation }) => operation !== "limitations.report"), [])
})
