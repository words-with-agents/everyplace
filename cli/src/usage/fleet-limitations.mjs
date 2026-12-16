import { label } from "./label.mjs"
import { workflowTools } from "./workflow-report.mjs"

const machine = /^mc_[a-z0-9]{1,40}$/
const name = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/
const impacts = ["blocked", "completed", "unknown"]
const toolName = { type: "string", pattern: name.source }

export const fleetTool = {
  name: "get_my_limitations",
  description: "Read private limitation counts from computers in this pairing’s workspace. Only approved names are visible. Filter by exact server and bare tool name, minimum reports or groups with at least one matching outcome. Defaults to seven UTC days. Follow nextPage.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      ...workflowTools[0].inputSchema.properties,
      machineId: { type: "string", pattern: machine.source },
      server: toolName, tool: toolName,
      minReports: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      impact: { type: "string", enum: impacts },
    },
  },
}

function validFilter(key, value) {
  switch (key) {
    case "days": return [1, 7, 30].includes(value)
    case "machineId": return typeof value === "string" && machine.test(value)
    case "server":
    case "tool": return label(value) === value && name.test(value)
    case "minReports": return Number.isSafeInteger(value) && value > 0
    case "impact": return impacts.includes(value)
    case "page": return Number.isInteger(value) && value > 0 && value <= 1_000_000
    default: return false
  }
}

const count = value => Number.isSafeInteger(value) && value >= 0
const totals = row => count(row?.reports) && count(row.completed) && count(row.blocked)
function fleetRow(row) {
  return totals(row) && count(row.unknown) && typeof row.feedback_type === "string"
    && (row.server === null ? row.tool === null : validFilter("server", row.server) && validFilter("tool", row.tool))
    && !("examples" in row || "summary" in row || "details" in row)
    && Array.isArray(row.daily) && row.daily.every(point => totals(point) && typeof point.day === "string")
}

export async function fleetLimitations(config, checkPairing, query) {
  checkPairing(true)
  const url = new URL("/api/device/limitations", config.server)
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    if (!validFilter(key, value)) throw new Error(`Filter ${Object.hasOwn(fleetTool.inputSchema.properties, key) ? key : "(unknown name)"} is not valid. Check it against the tool schema.`)
    url.searchParams.set(key, value)
  }
  let response
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${config.token}` }, redirect: "error", signal: AbortSignal.timeout(10_000),
    })
  } catch (error) {
    throw new Error(error?.name === "TimeoutError"
      ? "Everyplace did not answer within 10 s. Retry once. If it repeats, check the network and run everyplace status."
      : "Could not reach Everyplace. Check the network and the server address in everyplace status.")
  }
  if (!response.ok) throw Object.assign(new Error("Everyplace refused the request."), { status: response.status })
  const data = await response.json().catch(() => undefined)
  checkPairing(true)
  const { machines, coverage, rows, praise, nextPage } = data ?? {}
  if (!Array.isArray(machines) || !machines.every(m => validFilter("machineId", m?.id) && typeof m.name === "string" && typeof m.reporting === "boolean")
      || !count(coverage?.expectedMachines) || !count(coverage.reportingMachines) || !count(coverage.completeDays)
      || !Array.isArray(rows) || !rows.every(fleetRow) || !Array.isArray(praise) || !praise.every(fleetRow)
      || !(nextPage === null || validFilter("page", nextPage)))
    throw new Error("Everyplace answered in a format this CLI does not read. Update Everyplace on this computer and check the server version.")
  return { machines, coverage, rows, praise, nextPage }
}
