import { and, eq, gt, lt, isNull, or, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { computerJobs as jobs, everyplaceMachines } from "../databases/default/everyplace.ts"
import type { JobsBody } from "./everyplace-schemas.ts"
import { type Db, batchQueries, ownWorkspaceQuery } from "./everyplace.ts"

export async function saveJobs(db: Db, machineId: string, body: InferOutput<typeof JobsBody>, now = Date.now()) {
  const paired = eq(jobs.machineId, machineId)
  if ("clear" in body) {
    await db.update(jobs).set({ epoch: sql`${jobs.epoch} + 1`, reportedAt: null, report: null }).where(paired)
    return { ok: true }
  }
  if (body.epoch === true) {
    await db.insert(jobs).values({ machineId }).onConflictDoNothing()
    const [row] = await db.select({ epoch: jobs.epoch }).from(jobs).where(paired)
    if (!row) throw new HTTPError({ status: 401, message: "Pair this computer again." })
    return row
  }
  const { reportedAt, ...report } = body.report
  if (Math.abs(now - reportedAt) > 120_000)
    throw new HTTPError({ status: 422, message: "Check the clock on this computer." })
  const current = and(paired, eq(jobs.epoch, body.epoch))
  const [saved] = await db.update(jobs).set({ reportedAt, report })
    .where(and(current, or(isNull(jobs.reportedAt), lt(jobs.reportedAt, reportedAt)))).returning({ id: jobs.machineId })
  if (!saved && !(await db.select({ id: jobs.machineId }).from(jobs).where(current)).length)
    throw new HTTPError({ status: 409, message: "Job sharing changed. Enable sharing again to send jobs." })
  return { ok: true }
}

export async function workspaceJobs(db: Db, userId: string, workspaceId: string, now = Date.now()) {
  const [owned, rows] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ jobs }).from(jobs)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, jobs.machineId))
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), gt(jobs.reportedAt, now - 7 * 86_400_000))),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No workspace with that id." })
  return rows.flatMap(({ jobs: { machineId, reportedAt, report } }) =>
    report && reportedAt ? [{ machineId, reportedAt, ...report }] : [])
}
