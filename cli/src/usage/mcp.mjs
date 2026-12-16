import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { actionsTool, localActions } from "../actions-local.mjs"
import { serveTools } from "../mcp-stdio.mjs"
import { toolFailure } from "./failure.mjs"
import { localUsage } from "./index.mjs"

const date = { type: "string", description: "Inclusive UTC day, YYYY-MM-DD" }
const getUsage = {
  name: "get_local_usage",
  description: "Read this account's local history across all projects. Returns up to 50 daily totals and 50 events per page. Follow nextPage.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      from: date, to: date, page: { type: "integer", minimum: 1, maximum: 1_000_000 },
      sampleSkills: { type: "boolean", description: "Return only the first of every three calls per skill with adjacent activity, an execution assessment and optional current skill checks. Completion does not establish task success. Up to 50 samples per page." },
    },
  },
}
const teleproxy = {
  name: "get_teleproxy_usage",
  description: "Local HTTP inference totals for the last 30 UTC days by endpoint and route. Bytes measure whole request bodies. These are not tool calls.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: { promptSignals: { type: "boolean", description: "Return daily prompt cue counts instead of HTTP totals. Requires local prompt plugins." } },
  },
}

function requestTotals(file, promptSignals = false) {
  if (typeof promptSignals !== "boolean") throw new Error("Use a boolean for promptSignals.")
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

const share = {
  name: "share_usage",
  description: "With approval, send changed daily totals and names from all projects for the last 30 UTC days to the paired workspace.",
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}

// A local client can neither select a filesystem path nor choose the upload destination.
export async function serveUsage(input, output, where, upload, includeTeleproxy, workflows, includeActions) {
  const tools = upload ? [getUsage, share] : [getUsage]
  if (includeTeleproxy) tools.push(teleproxy)
  if (includeActions) tools.push(actionsTool)
  if (workflows) tools.push(...workflows.tools)
  let collectedAt = 0
  return serveTools(input, output, "everyplace-usage", tools, async (tool, args) => {
    if (workflows?.tools.includes(tool)) return workflows.call(tool.name, args)
    try {
      let value
      if (tool === actionsTool) {
        value = localActions(where.data, args)
      } else if (tool === teleproxy) {
        value = requestTotals(where.teleproxyUsage, args.promptSignals)
      } else if (tool === share) {
        await upload()
        value = { synced: true }
      } else {
        const page = args.page ?? 1
        const skipCollect = collectedAt > 0 && (page > 1 || Date.now() - collectedAt < 5_000)
        value = await localUsage(where, { page: 1, ...args, skipCollect })
        if (!skipCollect) collectedAt = Date.now()
      }
      return { result: { content: [{ type: "text", text: JSON.stringify(value) }] } }
    } catch (error) {
      return { result: { isError: true, content: [{ type: "text", text: tool === share ? "Could not share usage. Check pairing." : toolFailure(tool.name, error) }] } }
    }
  }, { instructions: workflows?.instructions })
}
