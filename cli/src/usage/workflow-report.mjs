import { label } from "./label.mjs"

const windows = [1, 7, 30]
const pageSize = 20
export const workflowCounters = [
  "runs", "attempts", "failures", "failedRuns", "recoveredRuns", "unknown", "skipped", "repeatedRuns",
  "confirmed", "pending", "unattributed", "emptySearches", "toolErrors", "transportErrors", "durationMs",
]

export const workflowTool = (name, description, extra = {}) => ({
  name,
  description: description + " Use the last 1, 7 (default) or 30 UTC days. Filter by exact server name. Follow nextPage. Sources may overlap. Runs count once per group. Coverage cutoff is the oldest reporting computer’s latest revision in epoch ms.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      days: { type: "integer", enum: windows },
      server: { type: "string", maxLength: 64 },
      ...extra,
      page: { type: "integer", minimum: 1, maximum: 1_000_000 },
    },
  },
})

export const workflowTools = [
  workflowTool("get_workflows", "Read runs, repeated attempts and confirmed deliveries by intent, actor, source and tool."),
  workflowTool("get_tool_friction", "Rank tools by runs with failures and see daily counts. Recovery means a later success of the same tool in that run. It does not prove task completion or measure human time."),
]

export function workflowKey({ source, server, tool, intent, actor }) {
  return [source, server, tool, intent, actor].join("\0")
}

export function workflowWindow(days = 7, now = Date.now()) {
  if (!windows.includes(days)) throw new Error("Choose 1, 7 or 30 days.")
  const date = ms => new Date(ms).toISOString().slice(0, 10)
  return { from: date(now - (days - 1) * 86_400_000), to: date(now) }
}

export function workflowScope(snapshots, { days, page = 1, server }, expectedMachines, now) {
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000 || (server !== undefined && label(server) !== server))
    throw new Error("Check the server or page.")
  const { from, to } = workflowWindow(days, now)
  const reporting = new Map()
  const coverage = new Map()
  const selected = snapshots.filter(({ day, complete }) => complete && day >= from && day <= to)
  for (const { day, machineId, updatedAt } of selected) {
    reporting.set(machineId, Math.max(reporting.get(machineId) ?? 0, updatedAt ?? 0))
    coverage.set(day, (coverage.get(day) ?? 0) + 1)
  }
  const completeDays = [...coverage.values()].filter(count => count === expectedMachines).length
  const cutoff = reporting.size ? Math.min(...reporting.values()) || null : null
  return { selected, coverage: { from, to, expectedMachines, reportingMachines: reporting.size, completeDays, cutoff } }
}

export function workflowPage(all, page = 1) {
  const rows = all.slice((page - 1) * pageSize, page * pageSize)
  return { rows, nextPage: page * pageSize < all.length ? page + 1 : null }
}

// Each source observes its own runs. One run can involve several tools, but has one intent and actor.
export function workflowTotals(name, snapshots, query, expectedMachines, now, include) {
  const { selected, coverage } = workflowScope(snapshots, query, expectedMachines, now)
  const friction = name === "get_tool_friction"
  const groups = new Map()
  let unattributed = 0
  for (const { day, rows } of selected) {
    for (const row of rows) {
      if ((query.server && row.server !== query.server) || (include && !include(row))) continue
      unattributed += row.unattributed
      const group = { source: row.source, server: row.server, tool: row.tool }
      if (!friction) Object.assign(group, { intent: row.intent, actor: row.actor })
      const key = workflowKey(group)
      const total = groups.get(key) ?? group
      for (const field of workflowCounters) total[field] = (total[field] ?? 0) + row[field]
      if (friction) {
        total.daily ??= new Map()
        const point = total.daily.get(day) ?? { day }
        for (const field of ["attempts", "failedRuns", "recoveredRuns"]) point[field] = (point[field] ?? 0) + row[field]
        total.daily.set(day, point)
      }
      groups.set(key, total)
    }
  }
  const rows = [...groups.values()]
  if (friction) for (const row of rows) row.daily = [...row.daily.values()].sort((a, b) => a.day.localeCompare(b.day))
  return { coverage: { ...coverage, unattributed }, rows }
}

export function workflowReport(name, snapshots, query = {}, expectedMachines = 1, now = Date.now()) {
  const { rows, coverage } = workflowTotals(name, snapshots, query, expectedMachines, now)
  const rank = name === "get_tool_friction" ? "failedRuns" : "runs"
  rows.sort((a, b) => b[rank] - a[rank] || workflowKey(a).localeCompare(workflowKey(b)))
  return { coverage, ...workflowPage(rows, query.page) }
}
