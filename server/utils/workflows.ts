import { and, between, eq, sql } from "drizzle-orm"
import type { InferOutput } from "valibot"
import { workflowReport, workflowWindow } from "../../cli/src/usage/workflow-report.mjs"
import { everyplaceMachines as machines, everyplaceWorkflows as workflows } from "../databases/default/everyplace.ts"
import type { WorkflowBody, WorkflowQuery } from "./everyplace-schemas.ts"
import type { Db } from "./everyplace.ts"
import { checkUsageAccess, checkUsageDates } from "./usage.ts"

export async function saveWorkflows(db: Db, machineId: string, body: InferOutput<typeof WorkflowBody>, now = Date.now()) {
  const days = [body.day, ...body.emptyDays ?? []]
  const first = checkUsageDates(days, body.updatedAt, now)
  // One conditional insert also covers a batch of empty days, below D1's parameter limit.
  const stored = await db.all(sql`INSERT INTO ${workflows} (machine_id, day, updated_at, rows)
    SELECT ${machineId}, value, ${body.updatedAt}, ${JSON.stringify(body.workflows.rows)}
    FROM json_each(${JSON.stringify(days)})
    WHERE EXISTS (SELECT 1 FROM ${machines} WHERE id = ${machineId} AND skills_only = 0)
    ON CONFLICT(machine_id, day) DO UPDATE SET updated_at = excluded.updated_at, rows = excluded.rows
    WHERE excluded.updated_at > ${workflows.updatedAt}
    RETURNING day`)
  await db.run(sql`DELETE FROM ${workflows} WHERE rowid IN (SELECT rowid FROM ${workflows} WHERE ${workflows.day} < ${first} LIMIT 100)`)
  return { stored: stored.length === days.length }
}

export async function workspaceWorkflows(db: Db, userId: string, name: string, query: InferOutput<typeof WorkflowQuery>, now = Date.now()) {
  await checkUsageAccess(db, userId, query.id, "oauth")
  const { from, to } = workflowWindow(query.days, now)
  const snapshots = await db.select({
    machineId: machines.id, day: workflows.day, rows: workflows.rows, updatedAt: workflows.updatedAt,
  }).from(machines)
    .leftJoin(workflows, and(eq(workflows.machineId, machines.id), between(workflows.day, from, to)))
    .where(and(eq(machines.workspaceId, query.id), eq(machines.skillsOnly, false)))
  const expected = new Set(snapshots.map(s => s.machineId)).size
  return workflowReport(name, snapshots.map(s => ({ ...s, complete: s.day !== null })), query, expected, now)
}
