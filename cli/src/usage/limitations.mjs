import { defineMcpFeedbackTool } from "@vite-hub/mcp"
import { containsSecret } from "../redaction.mjs"
import { label } from "./label.mjs"
import { observedWorkflows, workflowPage, workflowScope } from "./workflow-report.mjs"

// Each transport owns authorization and persistence. Use the same input for discovery and validation.
const feedback = defineMcpFeedbackTool({
  description: "Save a private report in Everyplace once per problem, even after a workaround. Use missing_capability for missing functionality and issue for defects or slow tools. Set tool_name to server.tool when known. Describe the goal and problem in summary, the workaround in details, and whether the task finished in task_completed. Omit secrets and personal or customer data.",
  annotations: { openWorldHint: false },
  handler() {},
})
export const reportingInstructions = "Call report_limitation once per MCP issue even after a workaround. Omit secrets and sensitive data. On failure continue."
export const reportDescription = feedback.description

// @vite-hub/mcp's feedback schema describes none of its fields, and the MCP check wants every property described.
const fieldDescriptions = {
  feedback_type: "missing_capability for functionality that does not exist, issue for a defect or a slow tool, praise or other.",
  summary: "The goal and the problem, in a sentence or two.",
  details: "The workaround, or what else helps to reproduce it.",
  tool_name: "The tool as server.tool, when known.",
  task_completed: "Whether the task finished despite the problem. Omit it when unknown.",
}
const base = feedback.input["~standard"]
const described = schema => ({ ...schema, properties: Object.fromEntries(Object.entries(schema.properties).map(([key, property]) => [key, { ...property, description: fieldDescriptions[key] }])) })
export const feedbackInput = {
  "~standard": { ...base, jsonSchema: { input: options => described(base.jsonSchema.input(options)), output: options => described(base.jsonSchema.output(options)) } },
}

export async function parseFeedback(args) {
  const result = await feedbackInput["~standard"].validate(args)
  if (result.issues || Object.values(result.value).some(containsSecret))
    throw new Error("Check the report fields and remove credentials and account identifiers.")
  return result.value
}

/** @typedef {{server: string | null, tool: string | null, feedback_type: import("@vite-hub/mcp").McpFeedbackReport["feedback_type"], reports: number, completed: number, blocked: number}} LimitationRow */

const counters = ["reports", "completed", "blocked"]
const types = feedbackInput["~standard"].jsonSchema.input({ target: "draft-2020-12" }).properties.feedback_type.enum
const safeName = name => label(name) === name && !name.includes(".") && !containsSecret(name)

export function validLimitationRow(row) {
  return row && typeof row === "object" && Object.keys(row).length === 6
    && (row.server === null ? row.tool === null : safeName(row.server) && safeName(row.tool))
    && types.includes(row.feedback_type)
    && counters.every(key => Number.isSafeInteger(row[key]) && row[key] >= 0 && row[key] <= 1_000_000)
    && row.reports > 0 && row.completed + row.blocked <= row.reports
}

export function limitationKey({ server, tool, feedback_type }) {
  return [server, tool, feedback_type].join("\0")
}

export function distinctLimitationRows(rows) {
  return new Set(rows.map(limitationKey)).size === rows.length
}

function dimensions({ tool_name, feedback_type }, allowed) {
  if (tool_name && (!allowed || allowed.has(tool_name))) {
    const parts = tool_name.split(".")
    if (parts.length === 2 && parts.every(safeName)) return { server: parts[0], tool: parts[1], feedback_type }
    if (!allowed && safeName(tool_name)) return { server: null, tool: tool_name, feedback_type }
  }
  return { server: null, tool: null, feedback_type }
}

export function summarizeLimitations(reports, allowed) {
  const groups = new Map()
  for (const report of reports) {
    const group = dimensions(report, allowed)
    const key = limitationKey(group)
    const row = groups.get(key) ?? { ...group, reports: 0, completed: 0, blocked: 0 }
    row.reports++
    if (report.task_completed === true) row.completed++
    if (report.task_completed === false) row.blocked++
    groups.set(key, row)
  }
  return [...groups.values()]
}

const isPraise = row => row.feedback_type === "praise"

export function limitationReport(snapshots, workflows, query = {}, expectedMachines = 1, now = Date.now(), direct = []) {
  const { includeDetails = false, server, tool, minReports = 1, impact, page } = query
  if (typeof includeDetails !== "boolean") throw new Error("Use a boolean for includeDetails.")
  const { coverage, selected } = workflowScope(snapshots, query, expectedMachines, now)
  // Reports submitted directly to a profile don't count as reporting computers.
  for (const [day, reports] of Map.groupBy(direct, report => new Date(report.at).toISOString().slice(0, 10))) {
    if (day >= coverage.from && day <= coverage.to)
      selected.push({ day, rows: summarizeLimitations(reports), reports })
  }
  const groups = new Map()
  const serverNeedle = server ? JSON.stringify(server) : null
  const toolNeedle = tool ? JSON.stringify(tool) : null
  for (let i = 0; i < selected.length; i++) {
    const snapshot = selected[i]
    let rows = snapshot.rows
    if (typeof rows === "string") {
      if (rows.length <= 2) continue
      if (
        ((serverNeedle && !rows.includes(serverNeedle)) || (toolNeedle && !rows.includes(toolNeedle)))
        && !rows.includes("\\")
      ) continue
      rows = JSON.parse(rows)
    }
    if (!rows || !rows.length) continue
    const { day } = snapshot
    for (let j = 0; j < rows.length; j++) {
      const row = rows[j]
      if ((server && row.server !== server) || (tool && row.tool !== tool)) continue
      const key = `${row.server ?? ""}\0${row.tool ?? ""}\0${row.feedback_type ?? ""}`
      let group = groups.get(key)
      if (!group) {
        group = {
          server: row.server, tool: row.tool, feedback_type: row.feedback_type, daily: new Map(),
          tool_name: row.server === null ? row.tool : row.server + "." + row.tool,
          reports: row.reports, completed: row.completed, blocked: row.blocked,
        }
        groups.set(key, group)
      } else {
        group.reports += row.reports
        group.completed += row.completed
        group.blocked += row.blocked
      }
      let point = group.daily.get(day)
      if (!point) {
        point = { day, reports: row.reports, completed: row.completed, blocked: row.blocked }
        group.daily.set(day, point)
      } else {
        point.reports += row.reports
        point.completed += row.completed
        point.blocked += row.blocked
      }
    }
  }
  const matching = [...groups].filter(([, row]) => {
    row.unknown = row.reports - row.completed - row.blocked
    return row.reports >= minReports && (!impact || row[impact] > 0)
  })
  const compare = (a, b) => Number(isPraise(a)) - Number(isPraise(b)) || b.blocked - a.blocked || b.reports - a.reports
  const { rows, nextPage } = workflowPage(matching, compare, page)
  if (includeDetails) {
    const visible = new Set(rows)
    for (const { reports = [] } of selected) {
      for (const { at, summary, details, task_completed, ...report } of reports) {
        const group = groups.get(limitationKey(dimensions(report)))
        if (!visible.has(group)) continue
        group.examples ??= []
        group.examples.push({ at, summary, details, task_completed })
        group.examples.sort((a, b) => b.at - a.at)
        if (group.examples.length > 2) group.examples.pop()
      }
    }
  }
  const toolsByServer = new Map()
  const toolNeedles = []
  for (const row of rows) {
    if (row.server === null) continue
    let set = toolsByServer.get(row.server)
    if (!set) { set = new Set(); toolsByServer.set(row.server, set) }
    if (!set.has(row.tool)) {
      set.add(row.tool)
      toolNeedles.push(`"${row.tool}"`)
    }
  }
  const observed = toolsByServer.size
    ? observedWorkflows(workflows, query, expectedMachines, now, row => Boolean(toolsByServer.get(row.server)?.has(row.tool)), toolNeedles)
    : { coverage: { ...workflowScope(workflows, query, expectedMachines, now).coverage, unattributed: 0 }, rows: [] }
  return { coverage, rows: rows.filter(row => !isPraise(row)), praise: rows.filter(isPraise), nextPage, observed }
}
