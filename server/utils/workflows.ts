import { and, between, eq, sql } from "drizzle-orm"
import type { InferOutput } from "valibot"
import { workflowReport, workflowWindow } from "../../cli/src/usage/workflow-report.mjs"
import { everyplaceMachines as machines, everyplaceWorkflows as workflows, everyplaceLimitations } from "../databases/default/everyplace.ts"
import type { WorkflowBody, WorkflowQuery } from "./everyplace-schemas.ts"
import { batchQueries, type Db } from "./everyplace.ts"
import { checkUsageAccess, checkUsageDates } from "./usage.ts"

type Days = typeof workflows | typeof everyplaceLimitations
type Revision = Pick<InferOutput<typeof WorkflowBody>, "day" | "updatedAt" | "emptyDays">

export async function saveDays(db: Db, table: Days, machineId: string, body: Revision, rows: Days["$inferSelect"]["rows"], now: number) {
  const days = [body.day, ...body.emptyDays ?? []]
  const first = checkUsageDates(days, body.updatedAt, now)
  // One conditional insert also covers a batch of empty days, below D1's parameter limit.
  const [stored] = await batchQueries(db, [
    () => db.all(sql`INSERT INTO ${table} (machine_id, day, updated_at, rows)
      SELECT ${machineId}, value, ${body.updatedAt}, ${JSON.stringify(rows)}
      FROM json_each(${JSON.stringify(days)})
      WHERE EXISTS (SELECT 1 FROM ${machines} WHERE id = ${machineId} AND skills_only = 0)
      ON CONFLICT(machine_id, day) DO UPDATE SET updated_at = excluded.updated_at, rows = excluded.rows
      WHERE excluded.updated_at > ${table.updatedAt}
      RETURNING day`),
    () => db.delete(table)
      .where(sql`rowid IN (SELECT rowid FROM ${table} WHERE ${table.day} < ${first} LIMIT 100)`),
  ] as const)
  return { stored: stored.length === days.length }
}

export function saveWorkflows(db: Db, machineId: string, body: InferOutput<typeof WorkflowBody>, now = Date.now()) {
  return saveDays(db, workflows, machineId, body, body.workflows.rows, now)
}

export async function workspaceDays(db: Db, table: Days, id: string, from: string, to: string) {
  const snapshots = await db.select({
    machineId: machines.id, machineName: machines.name, day: table.day, rows: table.rows, updatedAt: table.updatedAt,
  }).from(machines)
    .leftJoin(table, and(eq(table.machineId, machines.id), between(table.day, from, to)))
    .where(and(eq(machines.workspaceId, id), eq(machines.skillsOnly, false)))
  return snapshots.map(s => ({ ...s, complete: s.day !== null }))
}

export async function workspaceWorkflowsForWorkspace(db: Db, name: string, query: InferOutput<typeof WorkflowQuery>, now = Date.now()) {
  const { from, to } = workflowWindow(query.days, now)
  const snapshots = await workspaceDays(db, workflows, query.id, from, to)
  const expected = new Set(snapshots.map(s => s.machineId)).size
  return workflowReport(name, snapshots, query, expected, now)
}

export async function workspaceWorkflows(db: Db, userId: string, name: string, query: InferOutput<typeof WorkflowQuery>, now = Date.now()) {
  await checkUsageAccess(db, userId, query.id, "oauth")
  return workspaceWorkflowsForWorkspace(db, name, query, now)
}
