import { and, desc, eq, exists, gte, isNull, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import type { ComputerSession } from "../../shared/computer-activity.ts"
import { computerSessions as sessions, everyplaceMachines } from "../databases/default/everyplace.ts"
import type { ActivityBody, AnswerBody } from "./everyplace-schemas.ts"
import { type Db, ownWorkspace } from "./everyplace.ts"

const RETENTION = 30 * 86_400_000
const STALE_AFTER = 120_000
const MAX_WAIT = 30 * 60_000
const DELIVERY_GRACE = 10_000
const BATCH = 20 // D1 allows 100 bound parameters per statement.

export async function saveActivity(db: Db, machineId: string, body: InferOutput<typeof ActivityBody>, now = Date.now()) {
  if ("clear" in body) {
    await db.delete(sessions).where(eq(sessions.machineId, machineId))
    return { ok: true }
  }
  const cutoff = now - RETENTION
  const rows = body.sessions.map(({ id, updatedAt, ...details }) => {
    if (updatedAt < cutoff || updatedAt > now + 60_000)
      throw new HTTPError({ status: 422, message: "Send only activity from the last 30 days." })
    const question = details.question
    if (question && (question.expiresAt <= now || question.expiresAt > now + MAX_WAIT))
      throw new HTTPError({ status: 422, message: "Questions must expire within 30 minutes." })
    return { machineId, id, updatedAt, details }
  })
  for (let i = 0; i < rows.length; i += BATCH) {
    // Each explicit question gets its own id. Retried requests cannot reopen an answered question.
    await db.insert(sessions).values(rows.slice(i, i + BATCH)).onConflictDoUpdate({
      target: [sessions.machineId, sessions.id],
      set: { updatedAt: sql`excluded.updated_at`, details: sql`excluded.details`, answer: null },
      setWhere: sql`excluded.updated_at > ${sessions.updatedAt} AND json_extract(excluded.details, '$.status') != 'waiting'`,
    })
  }
  await db.run(sql`DELETE FROM ${sessions} WHERE rowid IN (SELECT rowid FROM ${sessions} WHERE ${sessions.updatedAt} < ${cutoff} LIMIT 100)`)
  return { ok: true }
}

export async function workspaceActivity(db: Db, userId: string, workspaceId: string, now = Date.now()) {
  await ownWorkspace(db, userId, workspaceId)
  const rows = await db.select({ session: sessions }).from(sessions)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, sessions.machineId))
    .where(and(eq(everyplaceMachines.workspaceId, workspaceId), gte(sessions.updatedAt, now - RETENTION)))
    .orderBy(desc(sessions.updatedAt))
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
