import assert from "node:assert/strict"
import { test } from "node:test"
// @ts-expect-error plain ESM without types
import { distinctLimitationRows, limitationReport, parseFeedback, summarizeLimitations, validLimitationRow } from "../cli/src/usage/limitations.mjs"
// @ts-expect-error plain ESM without types
import { reportTool, workflowTools } from "../cli/src/operations.mjs"
import { reportTool as sharedReportTool, workflowTools as sharedWorkflowTools } from "../shared/mcp-tools.ts"

const report = { tool_name: "drop.publish", feedback_type: "issue", summary: "Preview failed", details: "Retried" }

test("report_limitation advertises and enforces the ViteHub contract before storage", async () => {
  assert.deepEqual(sharedReportTool, reportTool)
  assert.deepEqual(sharedWorkflowTools, workflowTools.map(({ name, title, description }: { name: string; title: string; description: string }) => ({ name, title, description })))
  assert.equal(reportTool.annotations.readOnlyHint, false)
  assert.deepEqual(reportTool.inputSchema.required, ["feedback_type", "summary"])
  assert.equal(reportTool.inputSchema.additionalProperties, false)
  for (const feedback_type of ["missing_capability", "issue", "praise", "other"]) {
    const value = { ...report, feedback_type, task_completed: false }
    assert.deepEqual(await parseFeedback(value), value)
  }
  for (const fields of [
    { summary: " " }, { details: "x".repeat(2049) }, { tool_name: "a".repeat(257) }, { feedback_type: "unknown" },
    { task_completed: 0 }, { session: "untrusted" }, { details: "token=example_value" },
  ]) await assert.rejects(parseFeedback({ ...report, ...fields }))
})

test("sharing groups unauthorized names together, preserves unknown outcomes and rejects extra fields", () => {
  const reports = [report, { ...report, task_completed: true }, { ...report, task_completed: false },
    ...["other.private", "lookup", "drop.ghp_private", "https://private"].map(tool_name => ({ ...report, tool_name }))]
  const rows = summarizeLimitations(reports, new Set(["drop.publish", "drop.ghp_private"]))
  assert.deepEqual(rows, [
    { server: "drop", tool: "publish", feedback_type: "issue", reports: 3, completed: 1, blocked: 1 },
    { server: null, tool: null, feedback_type: "issue", reports: 4, completed: 0, blocked: 0 },
  ])
  assert.equal(summarizeLimitations(reports, new Set()).length, 1)
  assert.ok(rows.every(validLimitationRow))
  assert.ok(distinctLimitationRows(rows))
  assert.ok(!distinctLimitationRows([...rows, rows[0]]))
  for (const fields of [{ summary: "private" }, { tool: "ghp_private" }, { server: "drop.token" }, { feedback_type: "bad" },
    { server: null }, { tool: null }, { server: "", tool: "" }, { blocked: 3 }, { completed: -1 }, { reports: 1.5 }, { reports: 1_000_001 }])
    assert.ok(!validLimitationRow({ ...rows[0], ...fields }))
})

const now = Date.parse("2026-12-10T12:00Z")
const day = "2026-12-10"
const snapshot = { day, complete: true, machineId: "private", updatedAt: now, rows: summarizeLimitations([report]) }

test("direct and shared counts rank blocked tasks first, separate praise and show matching workflow evidence", () => {
  const direct = [
    { ...report, at: now - 86_400_000, task_completed: true },
    { ...report, at: now, task_completed: false, tool_name: "drop.read" },
    { ...report, at: now, tool_name: "drop.edit" },
    { ...report, at: now, feedback_type: "praise", task_completed: false },
    { ...report, at: now, tool_name: "other_app.edit" },
  ]
  const run = { source: "gateway", server: "drop", tool: "publish", attempts: 2, runs: 1, failedRuns: 1, recoveredRuns: 1, unattributed: 0 }
  const workflows = [{ ...snapshot, rows: [run, { ...run, tool: "unrelated" }, { ...run, source: "t3" }] }]
  const result = limitationReport([snapshot, { ...snapshot, machineId: "offline", complete: false }], workflows, { server: "drop" }, 2, now, direct)
  assert.deepEqual(result.rows.map((r: typeof report) => r.tool_name), ["drop.read", "drop.publish", "drop.edit"])
  assert.equal(result.coverage.reportingMachines, 1)
  assert.equal(result.coverage.completeDays, 0)
  assert.equal(result.rows[1].unknown, 1)
  assert.equal(result.rows[1].completed, 1)
  assert.deepEqual(result.rows[1].daily.map((p: { day: string }) => p.day), ["2026-12-09", day])
  assert.equal(result.praise[0].reports, 1)
  assert.equal(result.observed.rows.length, 2)
  assert.equal(result.observed.rows[0].daily[0].failedRuns, 1)
  assert.doesNotMatch(JSON.stringify(result), /private|unrelated|Preview failed|Retried/)
})

test("private examples are opt-in, bounded and scoped to the requested days and page", () => {
  const reports = [now - 3, now, now - 1].map(at => ({ ...report, at }))
  const direct = [{ ...report, at: now - 86_400_000, summary: "yesterday" }]
  const local = { ...snapshot, rows: summarizeLimitations(reports), reports }
  const value = limitationReport([local], [], { includeDetails: true, days: 1 }, 1, now, direct)
  assert.equal(value.rows[0].reports, 3)
  assert.deepEqual(value.rows[0].examples.map((r: { at: number }) => r.at), [now, now - 1])
  assert.equal(value.rows[0].examples[0].summary, report.summary)
  const many = Array.from({ length: 21 }, (_, i) => ({ ...report, tool_name: "drop.t" + i, at: now }))
  assert.equal(limitationReport([], [], {}, 0, now, many).nextPage, 2)
  const last = limitationReport([], [], { page: 2 }, 0, now, many)
  assert.equal(last.rows.length, 1)
  assert.equal(last.nextPage, null)
  assert.equal(last.coverage.reportingMachines, 0)
  for (const query of [{ includeDetails: "true" }, { page: 0 }, { server: "https://private" }, { days: 10 }])
    assert.throws(() => limitationReport([], [], query))
})

test("literal other names never match masked or unqualified reports and still match observed tools", () => {
  const direct = ["other.publish", "publish", "other.other", "https://private"].map((tool_name, i) =>
    ({ ...report, at: now, tool_name, summary: "example " + i }))
  const rows = summarizeLimitations(direct, new Set(["other.publish", "other.other"]))
  assert.equal(rows.length, 3)
  assert.ok(rows.every(validLimitationRow))
  const hidden = rows.find((row: { server: string | null }) => row.server === null)
  assert.equal(hidden.reports, 2)
  assert.equal(hidden.tool, null)
  const workflows = [{ ...snapshot, rows: ["publish", "other"].map(tool => ({
    source: "gateway", server: "other", tool, attempts: 1, runs: 1, failedRuns: 1, recoveredRuns: 0, unattributed: 0,
  })) }]
  const read = (query: object) => limitationReport([{ ...snapshot, rows }], workflows, { ...query, includeDetails: true }, 1, now, direct)
  const all = read({})
  assert.equal(all.rows.length, 4)
  for (const [i, name] of ["other.publish", "publish", "other.other", null].entries()) {
    const row = all.rows.find((row: { tool_name: string | null }) => row.tool_name === name)
    assert.equal(row.examples.length, 1)
    assert.equal(row.examples[0].summary, "example " + i)
  }
  const exact = read({ server: "other" })
  assert.deepEqual(exact.rows.map((r: typeof report) => r.tool_name).sort(), ["other.other", "other.publish"])
  assert.deepEqual(exact.observed.rows.map((r: { tool: string }) => r.tool).sort(), ["other", "publish"])
  const missing = limitationReport([{ ...snapshot, rows: [hidden] }], workflows, {}, 1, now, [direct[1]])
  assert.deepEqual(missing.observed.rows, [])
})
