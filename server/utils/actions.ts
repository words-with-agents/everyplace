import { and, desc, eq, gte, gt, lt, or, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { computerActions as actions, everyplaceMachines as machines } from "../databases/default/everyplace.ts"
import type { ActionsBody, ActionLogFilters } from "./everyplace-schemas.ts"
import { batchQueries, type Db, ownWorkspaceQuery } from "./everyplace.ts"

export const ACTIONS_RETENTION = 30 * 86_400_000
const DEFAULT_LIMIT = 50

export async function saveActions(db: Db, machineId: string, body: InferOutput<typeof ActionsBody>, now = Date.now()) {
  if ("clear" in body) {
    // The epoch moves first, so an upload that was already in flight cannot put rows back.
    await db.update(machines).set({ actionsEpoch: sql`${machines.actionsEpoch} + 1` }).where(eq(machines.id, machineId))
    await db.delete(actions).where(eq(actions.machineId, machineId))
    return { ok: true }
  }
  if (body.epoch === true) {
    const [machine] = await db.select({ epoch: machines.actionsEpoch }).from(machines).where(eq(machines.id, machineId))
    if (!machine) throw new HTTPError({ status: 401, message: "Pair this computer again." })
    return machine
  }
  const { epoch } = body
  const cutoff = now - ACTIONS_RETENTION
  if (body.actions.some(({ at }) => at < cutoff || at > now + 60_000))
    throw new HTTPError({ status: 422, message: "Send only actions from the last 30 days." })
  const [, current] = await batchQueries(db, [
    () => db.run(sql`
      INSERT INTO ${actions} (machine_id, id, at, kind, actor, subject_kind, subject, cause, outcome, parent_id, project)
      SELECT ${machines.id}, json_extract(row.value, '$.id'), json_extract(row.value, '$.at'), json_extract(row.value, '$.kind'),
        json_extract(row.value, '$.actor'), json_extract(row.value, '$.subjectKind'), json_extract(row.value, '$.subject'),
        json_extract(row.value, '$.cause'), json_extract(row.value, '$.outcome'), json_extract(row.value, '$.parentId'),
        json_extract(row.value, '$.project')
      FROM ${machines}, json_each(${JSON.stringify(body.actions)}) AS row
      WHERE ${machines.id} = ${machineId} AND ${machines.actionsEpoch} = ${epoch} AND ${machines.skillsOnly} = 0
      ON CONFLICT (machine_id, id) DO UPDATE SET outcome = excluded.outcome
    `),
    () => db.select({ epoch: machines.actionsEpoch }).from(machines).where(eq(machines.id, machineId)),
    // Per computer, so the delete walks the (machine_id, at) index.
    () => db.delete(actions).where(sql`rowid IN (SELECT rowid FROM ${actions} WHERE ${actions.machineId} = ${machineId} AND ${actions.at} < ${cutoff} LIMIT 100)`),
  ] as const)
  if (!current[0]) throw new HTTPError({ status: 401, message: "Pair this computer again." })
  if (epoch !== current[0].epoch)
    throw new HTTPError({ status: 409, message: "Action sharing changed. Enable sharing again to send actions." })
  return { ok: true }
}

/** One page of the workspace's actions, newest first. `nextCursor` goes back as `before` for older ones. */
export async function workspaceActions(db: Db, userId: string, workspaceId: string, query: InferOutput<typeof ActionLogFilters> = {}, now = Date.now()) {
  const limit = query.limit ?? DEFAULT_LIMIT
  const [at, id] = query.before ? [Number(query.before.split(".")[0]), query.before.slice(query.before.indexOf(".") + 1)] : []
  const [owned, rows] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ action: actions }).from(actions)
      .innerJoin(machines, eq(machines.id, actions.machineId))
      .where(and(
        eq(machines.workspaceId, workspaceId),
        gte(actions.at, now - ACTIONS_RETENTION),
        query.machineId ? eq(actions.machineId, query.machineId) : undefined,
        query.kind ? eq(actions.kind, query.kind) : undefined,
        query.after === undefined ? undefined : gt(actions.at, query.after),
        at === undefined ? undefined : or(lt(actions.at, at), and(eq(actions.at, at), lt(actions.id, id!))),
      ))
      .orderBy(desc(actions.at), desc(actions.id)).limit(limit + 1),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No workspace with that id." })
  const page = rows.slice(0, limit).map(({ action }) => ({
    machineId: action.machineId, id: action.id, at: action.at, kind: action.kind, actor: action.actor,
    subjectKind: action.subjectKind, subject: action.subject, cause: action.cause, outcome: action.outcome,
    parentId: action.parentId, project: action.project,
  }))
  const last = page.at(-1)
  return { actions: page, nextCursor: rows.length > limit && last ? `${last.at}.${last.id}` : null }
}
