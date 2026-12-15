import { label } from "./label.mjs"
import { workflowCounters, workflowKey } from "./workflow-report.mjs"

export const maxWorkflowRows = 512
const sources = ["t3", "executor", "invoke", "claude", "codex", "gateway"]
const intents = ["read", "publish", "comment", "search", "cleanup", "other", "unknown"]
const actors = ["user", "agent", "automation", "unknown"]

export function validWorkflowRow(row) {
  return row && typeof row === "object" && Object.keys(row).length === workflowCounters.length + 5
    && sources.includes(row.source) && intents.includes(row.intent) && actors.includes(row.actor)
    && label(row.server) === row.server && label(row.tool) === row.tool
    && workflowCounters.every(field => Number.isSafeInteger(row[field]) && row[field] >= 0
      && row[field] <= (field === "durationMs" ? 10 ** 13 : 1_000_000))
    && row.runs > 0 && row.failedRuns <= row.runs && row.failedRuns <= row.failures
    && row.unattributed <= row.runs && row.repeatedRuns <= row.runs - row.unattributed
    && row.recoveredRuns <= row.failedRuns && row.recoveredRuns <= row.repeatedRuns
    && row.toolErrors + row.transportErrors === row.failures
    && row.failures + row.unknown + row.confirmed + row.pending <= row.attempts
}

export function distinctWorkflowRows(rows) {
  return new Set(rows.map(workflowKey)).size === rows.length
}
