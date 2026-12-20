import { and, desc, eq, exists, gte, isNull, lt, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import type { ComputerSession } from "../../shared/computer-activity.ts"
import { computerSessions as sessions, everyplaceMachines } from "../databases/default/everyplace.ts"
import type { ActivityBody, AnswerBody } from "./everyplace-schemas.ts"
import { type Db, batchQueries, ownWorkspace, ownWorkspaceQuery } from "./everyplace.ts"
import { machineWhere, type MachineKeys } from "./machine-keys.ts"

const RETENTION = 30 * 86_400_000
const STALE_AFTER = 120_000
const MAX_WAIT = 30 * 60_000
const DELIVERY_GRACE = 10_000
const currentEpoch = eq(sessions.epoch, everyplaceMachines.activityEpoch)

async function activityEpoch(db: Db, machineId: string) {
  const [machine] = await db.select({ epoch: everyplaceMachines.activityEpoch }).from(everyplaceMachines)
    .where(eq(everyplaceMachines.id, machineId))
  if (!machine) throw new HTTPError({ status: 401, message: "Pair this computer again." })
  return machine.epoch
}

export async function saveActivity(db: Db, machineId: string, body: InferOutput<typeof ActivityBody>, now = Date.now()) {
  if ("clear" in body) {
    const [machine] = await db.update(everyplaceMachines).set({ activityEpoch: sql`${everyplaceMachines.activityEpoch} + 1` })
      .where(eq(everyplaceMachines.id, machineId)).returning({ epoch: everyplaceMachines.activityEpoch })
    if (machine) await db.delete(sessions).where(and(eq(sessions.machineId, machineId), lt(sessions.epoch, machine.epoch)))
    return { ok: true }
  }
  if (!("sessions" in body)) return { epoch: await activityEpoch(db, machineId) }
  const { epoch } = body
  const cutoff = now - RETENTION
  const rows = body.sessions.map(({ id, updatedAt, ...details }) => {
    if (updatedAt < cutoff || updatedAt > now + 60_000)
      throw new HTTPError({ status: 422, message: "Send only activity from the last 30 days." })
    const question = details.question
    if (question && (question.expiresAt <= now || question.expiresAt > now + MAX_WAIT))
      throw new HTTPError({ status: 422, message: "Questions must expire within 30 minutes." })
    return { id, updatedAt, details }
  })
  const [, current] = await batchQueries(db, [
    () => db.run(sql`
      INSERT INTO ${sessions} (machine_id, id, updated_at, epoch, details)
      SELECT ${everyplaceMachines.id}, json_extract(row.value, '$.id'), json_extract(row.value, '$.updatedAt'),
        ${everyplaceMachines.activityEpoch}, json_extract(row.value, '$.details')
      FROM ${everyplaceMachines}, json_each(${JSON.stringify(rows)}) AS row
      WHERE ${everyplaceMachines.id} = ${machineId} AND ${everyplaceMachines.activityEpoch} = ${epoch}
      ON CONFLICT (machine_id, id) DO UPDATE SET
        updated_at = excluded.updated_at, epoch = excluded.epoch, details = excluded.details, answer = NULL
      WHERE excluded.epoch > ${sessions.epoch} OR (
        excluded.updated_at > ${sessions.updatedAt} AND json_extract(excluded.details, '$.status') != 'waiting'
      )
    `),
    () => db.select({ epoch: everyplaceMachines.activityEpoch }).from(everyplaceMachines)
      .where(eq(everyplaceMachines.id, machineId)),
    () => db.delete(sessions)
      .where(sql`rowid IN (SELECT rowid FROM ${sessions} WHERE ${sessions.updatedAt} < ${cutoff} LIMIT 100)`),
  ] as const)
  const machine = current[0]
  if (!machine) throw new HTTPError({ status: 401, message: "Pair this computer again." })
  if (epoch !== machine.epoch)
    throw new HTTPError({ status: 409, message: "Activity sharing changed. Enable sharing again to send activity." })
  return { ok: true }
}

export async function workspaceActivity(db: Db, userId: string, workspaceId: string, now = Date.now()) {
  const [owned, rows] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ session: sessions }).from(sessions)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, sessions.machineId))
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), currentEpoch, gte(sessions.updatedAt, now - RETENTION)))
      .orderBy(desc(sessions.updatedAt)),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return {
    sessions: rows.map(({ session: { machineId, id, updatedAt, details, answer } }): ComputerSession => {
      const { question, status, ...metadata } = details
      const row = { machineId, id, updatedAt, ...metadata }
      if (question && !answer && question.expiresAt > now) return { ...row, status, question }
      if (question || (status === "running" && now - updatedAt >= STALE_AFTER)) return { ...row, status: "idle" }
      return { ...row, status }
    }),
  }
}

const openQuestion = (machineId: string, id: string, now: number) => and(
  eq(sessions.machineId, machineId), eq(sessions.id, id),
  sql`EXISTS (SELECT 1 FROM ${everyplaceMachines} WHERE ${everyplaceMachines.id} = ${machineId} AND ${currentEpoch})`,
  sql`json_extract(${sessions.details}, '$.question.expiresAt') > ${now}`,
)

export async function answerQuestion(db: Db, userId: string, workspaceId: string, body: InferOutput<typeof AnswerBody>, now = Date.now()) {
  await ownWorkspace(db, userId, workspaceId)
  const { machineId, id, answer } = body
  const [saved] = await db.update(sessions).set({ answer }).where(and(
    openQuestion(machineId, id, now),
    isNull(sessions.answer),
    exists(db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, machineId)))),
    sql`EXISTS (SELECT 1 FROM json_each(${sessions.details}, '$.question.choices') WHERE value = ${answer})`,
  )).returning({ id: sessions.id })
  if (!saved) throw new HTTPError({ status: 409, message: "This choice is no longer available." })
  return { ok: true }
}

export async function deviceAnswer(db: Db, machineId: string, id: string, now = Date.now()) {
  const [row] = await db.select({ answer: sessions.answer }).from(sessions).where(openQuestion(machineId, id, now - DELIVERY_GRACE))
  return { answer: row?.answer ?? null }
}

export async function deviceAnswerFromToken(db: Db, keys: MachineKeys, authorization: string | null | undefined, id: string, now = Date.now()) {
  const [row] = await db.select({
    machineId: everyplaceMachines.id,
    answer: sessions.answer,
  }).from(everyplaceMachines)
    .leftJoin(sessions, and(
      eq(sessions.machineId, everyplaceMachines.id),
      eq(sessions.id, id),
      currentEpoch,
      sql`json_extract(${sessions.details}, '$.question.expiresAt') > ${now - DELIVERY_GRACE}`,
    ))
    .where(await machineWhere(keys, authorization))
  if (!row) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  return { answer: row.answer ?? null }
}
