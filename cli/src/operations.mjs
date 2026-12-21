import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { toStandardJsonSchema } from "@valibot/to-json-schema"
import * as v from "valibot"
import { createMcpServer, toolOf } from "whocalls/mcp"
import { createRegistry, defineOperation, OperationError, unchanged } from "whocalls"
import pkg from "../package.json" with { type: "json" }
import { ClaudeFallbackState, DeviceFallbackEdit, fallbackReport } from "./teleproxy-shared.mjs"
import { toolFailure } from "./usage/failure.mjs"
import { feedbackInput, parseFeedback, reportDescription, reportingInstructions } from "./usage/limitations.mjs"
import { usageText } from "./usage/text.mjs"
import { workflowDescriptions } from "./usage/workflow-report.mjs"

const operation = defineOperation()

// What a tool call may reach: `app` holds the paired data folder, the pairing and the grants the person
// gave this server (--workflows, --decisions, ...). A grant limits agents; the CLI is the person.
const grant = name => ({
  allow: ctx => ctx.caller !== "mcp" || ctx.app.grants.has(name) ? true : { needs: `the --${name} flag on everyplace mcp or gateway` },
})

// Tell an agent which tool failed and the next step, without echoing error text from files, sqlite or servers.
const guarded = (tool, run, changed) => async (input, ctx) => {
  try {
    return await run(input, ctx)
  } catch (error) {
    if (error instanceof OperationError) throw error
    throw new OperationError({ code: "EVERYPLACE_FAILED", why: toolFailure(tool, error), ...(changed && { changed }) })
  }
}
const reading = (tool, run) => guarded(tool, run, "no")

const json = schema => toStandardJsonSchema(schema)
const page = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1_000_000), v.description("Page number from nextPage, starting at 1."))
const day = v.pipe(v.string(), v.description("Inclusive UTC day, YYYY-MM-DD"))
const name = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/))
const windowDays = v.picklist([1, 7, 30])
// The saved pairing may be checked against the profile and server a person copied from the dashboard.
const destination = {
  workspace: v.optional(v.pipe(v.string(), v.description("Profile id to check against this computer's pairing. Use with server."))),
  server: v.optional(v.pipe(v.string(), v.description("Server URL to check against this computer's pairing. Use with the profile id."))),
}
const workflowQuery = {
  days: v.optional(v.pipe(windowDays, v.description("UTC days to read: 1, 7 or 30."))),
  server: v.optional(v.pipe(v.string(), v.maxLength(64), v.description("Exact server name to keep."))),
  page: v.optional(page),
}

const usage = operation({
  name: "usage.local",
  kind: "read",
  openWorld: false,
  description: "Read this account's local history across all projects. Returns up to 50 daily totals and 50 events per page. Follow nextPage.",
  ...grant("local-usage"),
  input: json(v.strictObject({
    from: v.optional(day),
    to: v.optional(day),
    page: v.optional(page),
    sampleSkills: v.optional(v.pipe(v.boolean(), v.description("Return only the first of every three calls per skill with adjacent activity, an execution assessment and optional current skill checks. Completion does not establish task success. Up to 50 samples per page."))),
  })),
  run: reading("get_local_usage", async (input, { app, caller }) => {
    const first = app.usage.collectedAt === 0
    const skipCollect = !first && ((input.page ?? 1) > 1 || Date.now() - app.usage.collectedAt < 5_000)
    const { localUsage } = await import("./usage/index.mjs")
    // An agent gets pages that fit its context. A person who names no page gets every daily total.
    const value = await localUsage(app.where, { ...(caller === "mcp" && { page: 1 }), ...input, skipCollect })
    if (!skipCollect) app.usage.collectedAt = Date.now()
    return value
  }),
  mcp: { tool: "get_local_usage", title: "Read local usage" },
  cli: { command: ["usage"], format: usageText },
})

const costs = operation({
  name: "usage.costs",
  kind: "read",
  openWorld: false,
  description: "Local model tokens, cache hit rate, reported costs and list-price estimates. Defaults to the last 30 UTC days by actor.",
  input: json(v.strictObject({
    from: v.optional(day),
    to: v.optional(day),
    groupBy: v.optional(v.picklist(["actor", "project", "run", "pr", "session", "source", "model"])),
  })),
  run: reading("usage.costs", async (input, { app }) => (await import("./usage/index.mjs")).usageCosts(app.where, input)),
  cli: { command: ["usage", "costs"] },
  exclude: { mcp: "The local user alone can inspect per-project and per-run costs." },
})

function requestTotals(file, promptSignals) {
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (promptSignals) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_signals'").get()) return []
      return db.prepare(`SELECT day, signal, hits FROM prompt_signals
        WHERE day BETWEEN date('now', '-29 days') AND date('now') ORDER BY day DESC, signal`).all()
    }
    return db.prepare(`SELECT day, endpoint, route, requests, errors, bytes, durationMs FROM requests
      WHERE day BETWEEN date('now', '-29 days') AND date('now') ORDER BY day DESC, endpoint, route`).all()
  } finally {
    db.close()
  }
}

const teleproxy = operation({
  name: "usage.teleproxy",
  kind: "read",
  openWorld: false,
  description: "Local HTTP inference totals for the last 30 UTC days by endpoint and route. Bytes measure whole request bodies. These are not tool calls.",
  input: json(v.strictObject({
    promptSignals: v.optional(v.pipe(v.boolean(), v.description("Return daily prompt cue counts instead of HTTP totals. Requires local prompt plugins."))),
  })),
  ...grant("teleproxy-usage"),
  run: reading("get_teleproxy_usage", ({ promptSignals }, { app }) => requestTotals(app.where.teleproxyUsage, promptSignals)),
  mcp: { tool: "get_teleproxy_usage", title: "Read Teleproxy usage" },
  cli: { command: ["usage", "teleproxy"] },
})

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
  run: reading("get_workflows", (input, { app }) => app.client({}).report("get_workflows", input)),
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
  run: reading("get_tool_friction", (input, { app }) => app.client({}).report("get_tool_friction", input)),
  mcp: { tool: "get_tool_friction", title: "Rank tool friction" },
  exclude: { cli: "Run everyplace workflows, which refreshes this computer's history and prints it." },
})

const decisions = operation({
  name: "decisions.read",
  kind: "read",
  openWorld: false,
  description: "Count deferred decision rounds by observed stage, including outstanding answers and resumptions, in this profile's local log.",
  input: json(v.strictObject(destination)),
  ...grant("decisions"),
  run: reading("get_decisions", async (input, { app }) => {
    app.checkDestination(input)
    app.checkPairing(false)
    const { decisionReport } = await import("./usage/decisions.mjs")
    return decisionReport(app.where.data, app.config?.workspaceId)
  }),
  mcp: { tool: "get_decisions", title: "Count decisions" },
  cli: { command: ["decisions"] },
})

const fleet = operation({
  name: "limitations.fleet",
  kind: "read",
  openWorld: false,
  description: "Read private limitation counts from computers in this pairing’s profile. Only approved names are visible. Filter by exact server and bare tool name, minimum reports or groups with at least one matching outcome. Defaults to seven UTC days. Follow nextPage.",
  input: json(v.strictObject({
    ...workflowQuery,
    workspace: destination.workspace,
    pairingServer: v.optional(v.pipe(v.string(), v.description("Server URL to check against this computer's pairing. Use with the profile id."))),
    machineId: v.optional(v.pipe(v.string(), v.regex(/^mc_[a-z0-9]{1,40}$/), v.description("Computer id, mc_ followed by its code."))),
    server: v.optional(v.pipe(name, v.description("Exact server name to keep."))),
    tool: v.optional(v.pipe(name, v.description("Exact bare tool name to keep."))),
    minReports: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.description("Smallest number of reports a group needs."))),
    impact: v.optional(v.pipe(v.picklist(["blocked", "completed", "unknown"]), v.description("Keep groups with at least one report with this outcome."))),
  })),
  ...grant("fleet-limitations"),
  run: reading("get_my_limitations", async ({ workspace, pairingServer, ...query }, { app }) => {
    app.checkDestination({ workspace, server: pairingServer })
    app.checkPairing(false)
    const { fleetLimitations } = await import("./usage/fleet-limitations.mjs")
    return fleetLimitations(app.config, full => app.checkPairing(full), query)
  }),
  mcp: { tool: "get_my_limitations", title: "Read fleet limitations" },
  cli: { command: ["limitations", "fleet"] },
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
    await app.client({}).saveReport(await parseFeedback(input))
    return { saved: true }
  }, "no"),
  report: () => "Report saved locally.",
  mcp: { tool: "report_limitation", title: "Report a limitation" },
  exclude: { cli: "Agents file reports over MCP. Run everyplace limitations to read them on this computer." },
})

const sharing = operation({
  name: "limitations.sharing",
  kind: "write",
  idempotent: true,
  description: "Show, enable, pause or withdraw automatic sharing of limitation counts with the paired profile. Enabling replaces the list of approved names. Report text stays on this computer.",
  input: json(v.strictObject({
    action: v.pipe(v.picklist(["status", "sync", "pause", "withdraw"]), v.description("status shows it, sync enables it, pause keeps shared counts, withdraw retracts them.")),
    limitationTool: v.optional(v.pipe(v.array(v.string()), v.description("Approved name as server.tool. Only with sync."))),
    ...destination,
  })),
  run: guarded("limitations.sharing", async ({ action, limitationTool, workspace, server }, { app }) => {
    app.checkDestination({ workspace, server })
    if (limitationTool && action !== "sync") throw new Error("Use --limitation-tool with sync.")
    const state = await app.client({ [action]: true, "limitation-tool": limitationTool }).configureLimitations()
    return action === "status" ? unchanged(state) : state
  }),
  report: (state, { action }) => `Limitation sharing is ${state.sync ? "on" : "off"} after ${action}.`,
  cli: { command: ["limitations", "sharing"], positional: ["action"] },
  exclude: { mcp: "Sharing counts is the person's decision: run everyplace limitations sharing in a terminal." },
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
    instructions: app.grants.has("report-limitations")
      ? `${reportingInstructions} Report text stays on this computer. Only opted-in counts and approved tool names sync.`
      : undefined,
  }
}
