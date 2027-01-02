import * as v from "valibot"
import { createMcpServer, toolOf } from "whocalls/mcp"
import { createRegistry } from "whocalls"
import pkg from "../package.json" with { type: "json" }
import { costs, decisions, fleet, grant, guarded, json, operation, reading, sharing, teleproxy, usage, workflowQuery } from "./operations-cli.mjs"
import { ClaudeFallbackState, DeviceFallbackEdit, fallbackReport } from "./teleproxy-shared.mjs"
import { feedbackInput, parseFeedback, reportDescription, reportingInstructions } from "./usage/limitations.mjs"
import { workflowDescriptions } from "./usage/workflow-report.mjs"

async function fallbackRule(input, { app }) {
  app.checkPairing(true)
  if (input.machineId && input.machineId !== app.config.machineId)
    throw new Error("Read this primary’s rule with get_claude_fallback first.")
  let state
  try {
    state = await app.fallback(input)
  } catch (error) {
    if (error.status === 409) throw new Error("The rule or primary changed. Read get_claude_fallback again before editing.")
    if (error.status === 403) throw new Error("Check the full primary pairing and edit permission in Teleproxy settings.")
    throw error
  }
  app.checkPairing(true)
  if (!v.is(ClaudeFallbackState, state) || state.machineId !== app.config.machineId)
    throw new Error("Unexpected fallback response. Check the pairing and server version.")
  return state
}

const readFallback = operation({
  name: "teleproxy.fallback",
  kind: "read",
  description: "Read this primary’s ordered Claude fallback rules, machineId and revision. A null rule means fallback is off.",
  input: json(v.strictObject({})),
  ...grant("claude-fallback"),
  run: reading("get_claude_fallback", fallbackRule),
  mcp: { tool: "get_claude_fallback", title: "Read Claude fallback" },
  exclude: { cli: "Use vitehub everyplace claude-fallback as the profile owner." },
})

const editFallback = operation({
  name: "teleproxy.set-fallback",
  kind: "destructive",
  description: "After user approval, pass confirm true, machineId and revision from get_claude_fallback. Set rule to an ordered list of from, to, appliesTo (sdk for T3 and other SDK clients, cli for command line, all for both) and remainingPercent, or null to disable.",
  input: json(DeviceFallbackEdit),
  ...grant("manage-claude-fallback"),
  run: guarded("set_claude_fallback", fallbackRule),
  report: ({ rule }) => fallbackReport(rule),
  mcp: { tool: "set_claude_fallback", title: "Change Claude fallback" },
  exclude: { cli: "Use vitehub everyplace set-claude-fallback as the profile owner." },
})

const share = operation({
  name: "usage.share",
  kind: "destructive",
  openWorld: true,
  description: "With approval, send changed daily totals and names from all projects for the last 30 UTC days to the paired profile.",
  input: json(v.strictObject({})),
  allow: ctx => ctx.app.upload ? true : { needs: "a pairing and the --share-usage flag on everyplace mcp" },
  run: guarded("share_usage", async (_input, { app }) => {
    await app.upload()
    return { synced: true }
  }),
  report: () => "Shared the last 30 UTC days of usage totals with the paired profile.",
  mcp: { tool: "share_usage", title: "Share usage" },
  exclude: { cli: "Run everyplace sync --share-usage, which shares the same totals with the pairing." },
})

const workflows = operation({
  name: "workflows.report",
  kind: "read",
  openWorld: false,
  description: workflowDescriptions.report,
  input: json(v.strictObject(workflowQuery)),
  ...grant("workflows"),
  run: reading("get_workflows", async (input, { app }) => (await app.client({})).report("get_workflows", input)),
  mcp: { tool: "get_workflows", title: "Read workflows" },
  exclude: { cli: "Run everyplace workflows, which refreshes this computer's history and prints it." },
})

const friction = operation({
  name: "workflows.friction",
  kind: "read",
  openWorld: false,
  description: workflowDescriptions.friction,
  input: json(v.strictObject(workflowQuery)),
  ...grant("workflows"),
  run: reading("get_tool_friction", async (input, { app }) => (await app.client({})).report("get_tool_friction", input)),
  mcp: { tool: "get_tool_friction", title: "Rank tool friction" },
  exclude: { cli: "Run everyplace workflows, which refreshes this computer's history and prints it." },
})

const report = operation({
  name: "limitations.report",
  kind: "write",
  additive: true,
  openWorld: false,
  description: reportDescription,
  input: feedbackInput,
  ...grant("report-limitations"),
  run: guarded("report_limitation", async (input, { app }) => {
    await (await app.client({})).saveReport(await parseFeedback(input))
    return { saved: true }
  }, "no"),
  report: () => "Report saved locally.",
  mcp: { tool: "report_limitation", title: "Report a limitation" },
  exclude: { cli: "Agents file reports over MCP. Run everyplace limitations to read them on this computer." },
})

export const operations = [usage, costs, teleproxy, readFallback, editFallback, share, workflows, friction, decisions, fleet, report, sharing]

export const registry = createRegistry(operations, {
  name: "everyplace",
  version: pkg.version,
  callers: ["cli", "mcp"],
})

// Name, description, annotations and schema come from the operations, for the hosted server's copy of these tools.
// toolOf returns undefined for an operation with no tool of its own; these have one.
const served = op => /** @type {import("whocalls/mcp").McpTool} */ (toolOf(op))
export const workflowTools = [workflows, friction].map(served)
export const reportTool = served(report)

// The MCP side of the registry for one process: the tools its grants allow, and the guidance that goes with them.
export function operationsServer(app) {
  return {
    operations: createMcpServer(registry, { context: () => ({ app }) }),
    instructions: app.grants.has("report-limitations") ? reportingInstructions : undefined,
  }
}
