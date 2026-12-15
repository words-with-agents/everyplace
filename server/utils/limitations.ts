import type { McpFeedbackReport } from "@vite-hub/mcp"
import { and, between, eq, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { limitationReport } from "../../cli/src/usage/limitations.mjs"
import { workflowWindow } from "../../cli/src/usage/workflow-report.mjs"
import type { LimitationBody, LimitationQuery } from "./everyplace-schemas.ts"
import { directLimitations as reports, everyplaceWorkspaces as spaces, everyplaceLimitations, everyplaceWorkflows } from "../databases/default/everyplace.ts"
import { ownWorkspace, type Db } from "./everyplace.ts"
import { checkUsageAccess, usageWindow } from "./usage.ts"
import { saveDays, workspaceDays } from "./workflows.ts"

export function saveLimitations(db: Db, machineId: string, body: InferOutput<typeof LimitationBody>, now = Date.now()) {
  return saveDays(db, everyplaceLimitations, machineId, body, body.limitations.rows, now)
}

export async function workspaceLimitations(db: Db, userId: string, query: InferOutput<typeof LimitationQuery>, now = Date.now()) {
  const { id, includeDetails } = query
  const workspace = await checkUsageAccess(db, userId, id, "oauth")
  if (includeDetails && workspace.agentAccess !== "publish")
    throw new HTTPError({ status: 403, message: "Publish access required to read private examples." })
  const { from, to } = workflowWindow(query.days, now)
  const [snapshots, workflows, direct] = await Promise.all([
    workspaceDays(db, everyplaceLimitations, id, from, to),
    workspaceDays(db, everyplaceWorkflows, id, from, to),
    db.select({
      at: reports.at,
      report: includeDetails ? reports.report : sql`json_remove(${reports.report}, '$.summary', '$.details')`.mapWith(reports.report),
    }).from(reports).where(and(eq(reports.workspaceId, id), between(reports.at, Date.parse(from), now))),
  ])
  const expected = new Set(snapshots.map(s => s.machineId)).size
  return limitationReport(snapshots, workflows, query, expected, now, direct.map(({ at, report }) => ({ ...report, at })))
}

export async function reportLimitation(db: Db, userId: string, id: string, report: McpFeedbackReport, now = Date.now()) {
  const cutoff = Date.parse(usageWindow(now).first)
  await db.run(sql`DELETE FROM ${reports} WHERE id IN (SELECT id FROM ${reports} WHERE at < ${cutoff} LIMIT 100)`)
  // Check both grants in the write itself. A failed Drizzle query can include private parameters.
  let stored
  try {
    stored = await db.all(sql`INSERT INTO ${reports} (workspace_id, at, report)
      SELECT id, ${now}, ${JSON.stringify(report)} FROM ${spaces}
      WHERE id = ${id} AND user_id = ${userId} AND agent_access = 'publish' AND agent_usage_access = 1
      RETURNING id`)
  } catch {
    throw new HTTPError({ status: 500, message: "Could not save the report." })
  }
  if (!stored.length) throw new HTTPError({ status: 404, message: "Select a workspace with publish and usage access." })
  return { stored: true }
}

export async function clearLimitations(db: Db, userId: string, id: string) {
  await ownWorkspace(db, userId, id)
  await db.delete(reports).where(eq(reports.workspaceId, id))
  return { cleared: true }
}
