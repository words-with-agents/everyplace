import { and, between, eq, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { workflowReport, workflowWindow } from "../../cli/src/usage/workflow-report.mjs"
import { everyplaceMachines as machines, everyplaceWorkflows as workflows, everyplaceLimitations } from "../databases/default/everyplace.ts"
import { REMOVED_COMPUTER_MESSAGE, SKILLS_ONLY_MESSAGE, resolveMachineWhere, validateForDevice, type MachineAuth } from "./device-inline.ts"
import type { WorkflowBody, WorkflowQuery } from "./everyplace-schemas.ts"
import { batchQueries, type Db } from "./everyplace.ts"
import { checkUsageDates, usageAccessQuery } from "./usage.ts"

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

export async function saveDaysFromToken(
  db: Db,
  table: Days,
  auth: MachineAuth,
  body: Revision,
  rows: Days["$inferSelect"]["rows"],
  now: number,
) {
  const where = await resolveMachineWhere(auth)
  const days = [body.day, ...body.emptyDays ?? []]
  const first = await validateForDevice(db, where, () => checkUsageDates(days, body.updatedAt, now), { fullAccess: true })
  const [authorized, stored] = await batchQueries(db, [
    () => db.select({ id: machines.id, skillsOnly: machines.skillsOnly }).from(machines).where(where),
    () => db.all<{ day: string }>(sql`INSERT INTO ${table} (machine_id, day, updated_at, rows)
      SELECT ${machines.id}, value, ${body.updatedAt}, ${JSON.stringify(rows)}
      FROM ${machines}, json_each(${JSON.stringify(days)})
      WHERE ${where} AND ${machines.skillsOnly} = 0
      ON CONFLICT(machine_id, day) DO UPDATE SET updated_at = excluded.updated_at, rows = excluded.rows
      WHERE excluded.updated_at > ${table.updatedAt}
      RETURNING day`),
    () => db.delete(table)
      .where(sql`EXISTS (SELECT 1 FROM ${machines} WHERE ${where} AND ${machines.skillsOnly} = 0) AND rowid IN (SELECT rowid FROM ${table} WHERE ${table.day} < ${first} LIMIT 100)`),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (authorized[0].skillsOnly) throw new HTTPError({ status: 403, message: SKILLS_ONLY_MESSAGE })
  return { stored: stored.length === days.length }
}

export function saveWorkflowsFromToken(db: Db, auth: MachineAuth, body: InferOutput<typeof WorkflowBody>, now = Date.now()) {
  return saveDaysFromToken(db, workflows, auth, body, body.workflows.rows, now)
}

function workspaceDaysQuery(db: Db, table: Days, id: string, from: string, to: string) {
  return db.select({
    machineId: machines.id, machineName: machines.name, day: table.day, rows: table.rows, updatedAt: table.updatedAt,
  }).from(machines)
    .leftJoin(table, and(eq(table.machineId, machines.id), between(table.day, from, to)))
    .where(and(eq(machines.workspaceId, id), eq(machines.skillsOnly, false)))
}

export function rawWorkflowDaysQuery(db: Db, id: string, from: string, to: string, rows = sql<string | null>`${workflows.rows}`) {
  return db.select({
    machineId: machines.id, machineName: machines.name, day: workflows.day,
    rows: rows.as("rows"), updatedAt: workflows.updatedAt,
  }).from(machines)
    .leftJoin(workflows, and(eq(workflows.machineId, machines.id), between(workflows.day, from, to)))
    .where(and(eq(machines.workspaceId, id), eq(machines.skillsOnly, false)))
}

export async function workspaceDays(db: Db, table: Days, id: string, from: string, to: string) {
  const snapshots = await workspaceDaysQuery(db, table, id, from, to)
  return snapshots.map(s => ({ ...s, complete: s.day !== null }))
}

export async function workspaceWorkflowsForWorkspace(db: Db, name: string, query: InferOutput<typeof WorkflowQuery>, now = Date.now()) {
  const { from, to } = workflowWindow(query.days, now)
  const rawSnapshots = await rawWorkflowDaysQuery(db, query.id, from, to)
  const snapshots = rawSnapshots.map(s => ({ ...s, complete: s.day !== null }))
  const expected = new Set(snapshots.map(s => s.machineId)).size
  return workflowReport(name, snapshots, query, expected, now)
}

export async function workspaceWorkflows(db: Db, userId: string, name: string, query: InferOutput<typeof WorkflowQuery>, now = Date.now()) {
  const { from, to } = workflowWindow(query.days, now)
  const [owned, rawSnapshots] = await batchQueries(db, [
    () => usageAccessQuery(db, userId, query.id, "oauth"),
    () => rawWorkflowDaysQuery(db, query.id, from, to),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  const snapshots = rawSnapshots.map(s => ({ ...s, complete: s.day !== null }))
  const expected = new Set(snapshots.map(s => s.machineId)).size
  return workflowReport(name, snapshots, query, expected, now)
}
