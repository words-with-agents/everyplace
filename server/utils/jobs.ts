import { and, eq, gt, lt, isNull, or, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { computerJobs as jobs, everyplaceMachines } from "../databases/default/everyplace.ts"
import { REMOVED_COMPUTER_MESSAGE, assertDeviceAuthorized, resolveMachineWhere, type MachineAuth } from "./device-inline.ts"
import type { JobsBody } from "./everyplace-schemas.ts"
import { type Db, batchQueries, ownWorkspaceQuery } from "./everyplace.ts"

export async function saveJobsFromToken(db: Db, auth: MachineAuth, body: InferOutput<typeof JobsBody>, now = Date.now()) {
  const where = await resolveMachineWhere(auth)
  if ("clear" in body) {
    const [authorized] = await batchQueries(db, [
      () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(where),
      () => db.update(jobs).set({ epoch: sql`${jobs.epoch} + 1`, reportedAt: null, report: null })
        .where(sql`${jobs.machineId} = (SELECT ${everyplaceMachines.id} FROM ${everyplaceMachines} WHERE ${where})`),
    ] as const)
    if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
    return { ok: true }
  }
  if (body.epoch === true) {
    const [, [row]] = await batchQueries(db, [
      () => db.run(sql`INSERT INTO ${jobs} (machine_id) SELECT ${everyplaceMachines.id} FROM ${everyplaceMachines} WHERE ${where} ON CONFLICT DO NOTHING`),
      () => db.select({ epoch: jobs.epoch }).from(jobs)
        .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, jobs.machineId))
        .where(where),
    ] as const)
    if (!row) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
    return row
  }
  const { reportedAt, ...report } = body.report
  if (Math.abs(now - reportedAt) > 120_000) {
    await assertDeviceAuthorized(db, where)
    throw new HTTPError({ status: 422, message: "Check the clock on this computer." })
  }
  const [authorized, saved, [current]] = await batchQueries(db, [
    () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(where),
    () => db.update(jobs).set({ reportedAt, report })
      .where(and(
        sql`${jobs.machineId} = (SELECT ${everyplaceMachines.id} FROM ${everyplaceMachines} WHERE ${where})`,
        eq(jobs.epoch, body.epoch),
        or(isNull(jobs.reportedAt), lt(jobs.reportedAt, reportedAt)),
      ))
      .returning({ id: jobs.machineId }),
    () => db.select({ epoch: jobs.epoch }).from(jobs)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, jobs.machineId))
      .where(where),
  ] as const)
  if (!authorized[0]) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
  if (!saved[0] && current?.epoch !== body.epoch)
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
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return rows.flatMap(({ jobs: { machineId, reportedAt, report } }) =>
    report && reportedAt ? [{ machineId, reportedAt, ...report }] : [])
}
