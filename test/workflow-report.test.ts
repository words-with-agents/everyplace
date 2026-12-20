import assert from "node:assert/strict"
import { test } from "node:test"
// @ts-expect-error plain ESM without types
import { workflowReport } from "../cli/src/usage/workflow-report.mjs"

const now = Date.parse("2026-12-10T12:00Z")
const row = {
  source: "executor", intent: "publish", actor: "agent", server: "docs", tool: "publish",
  runs: 1, attempts: 2, failures: 1, failedRuns: 1, recoveredRuns: 1, unknown: 0, skipped: 0, repeatedRuns: 1,
  confirmed: 1, pending: 0, unattributed: 0, emptySearches: 0, toolErrors: 1, transportErrors: 0, durationMs: 200,
}

test("fixed UTC windows count complete machine days, never combine sources or duplicate a run across tools", () => {
  const days = [
    { day: "2026-12-03", complete: true, rows: [row] },
    { day: "2026-12-04", complete: true, rows: [row] },
    { day: "2026-12-10", complete: true, rows: [row, { ...row, source: "gateway" }, { ...row, server: "elsewhere" }] },
    { day: "2026-12-10", complete: false, machineId: "offline", rows: [row] },
  ]
  const report = workflowReport("get_workflows", days, { server: "docs" }, 2, now)
  assert.equal(report.rows.length, 2)
  assert.deepEqual(report.rows.map((r: typeof row) => [r.source, r.runs, r.repeatedRuns, r.confirmed]), [["executor", 2, 2, 2], ["gateway", 1, 1, 1]])
  assert.equal(report.coverage.from, "2026-12-04")
  assert.equal(report.coverage.to, "2026-12-10")
  assert.equal(report.coverage.reportingMachines, 1)
  assert.equal(report.coverage.completeDays, 0)
  assert.equal(workflowReport("get_workflows", days, { days: 1 }, 1, now).coverage.completeDays, 1)
  for (const args of [{ days: 2 }, { page: 0 }, { server: "https://private" }]) assert.throws(() => workflowReport("get_workflows", days, args))
})

test("tool friction ranks affected runs, reports later successes and keeps evidence by day", () => {
  const days = [
    { day: "2026-12-09", complete: true, rows: [row, { ...row, tool: "read" }] },
    { day: "2026-12-10", complete: true, rows: [{ ...row, actor: "user", confirmed: 0, recoveredRuns: 0, unknown: 1 }] },
  ]
  const { rows } = workflowReport("get_tool_friction", days, {}, 1, now)
  assert.equal(rows[0].tool, "publish")
  assert.equal(rows[0].failedRuns, 2)
  assert.equal(rows[0].recoveredRuns, 1)
  assert.equal(rows[0].unknown, 1)
  assert.equal(rows[0].daily[0].day, "2026-12-09")
  assert.equal(rows[0].daily[1].failedRuns, 1)
  assert.equal(rows[0].daily[1].recoveredRuns, 0)
  assert.ok(!("actor" in rows[0]))
})

test("tied tools keep their order across pages and return only their own daily counts", () => {
  const tools = Array.from({ length: 21 }, (_, i) => "tool" + String(20 - i).padStart(2, "0"))
  const days = ["2026-12-10", "2026-12-09"].map(day => ({
    day, complete: true, rows: tools.map(tool => ({ ...row, tool })),
  }))
  const first = workflowReport("get_tool_friction", days, {}, 1, now)
  assert.equal(first.nextPage, 2)
  assert.equal(first.rows.at(-1).tool, "tool19")
  const last = workflowReport("get_tool_friction", days, { page: first.nextPage }, 1, now)
  assert.equal(last.nextPage, null)
  assert.deepEqual(last.rows.map((r: typeof row) => r.tool), ["tool20"])
  assert.deepEqual(last.rows[0].daily.map((point: { day: string }) => point.day), ["2026-12-09", "2026-12-10"])
})
