import { and, asc, eq, gte, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { InferOutput } from "valibot"
import { loadoutMachines, loadoutUsage } from "../databases/default/loadout.ts"
import type { UsageBody } from "./loadout-schemas.ts"
import { ownWorkspace, type Db } from "./loadout.ts"

const USAGE_DAYS = 30
const DAY_MS = 86_400_000
const CLOCK_SKEW_MS = 5 * 60_000
const CLEANUP_BATCH = 100

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

function usageWindow(now: number) {
  return { first: utcDay(now - (USAGE_DAYS - 1) * DAY_MS), today: utcDay(now) }
}

export async function saveUsage(db: Db, machineId: string, body: InferOutput<typeof UsageBody>, now = Date.now()) {
  const { first, today } = usageWindow(now)
  if (body.day < first || body.day > today) throw new HTTPError({ status: 422, message: `Send only the last ${USAGE_DAYS} UTC days.` })
  if (body.updatedAt < Date.parse(body.day) || body.updatedAt > now + CLOCK_SKEW_MS) {
    throw new HTTPError({ status: 422, message: "updatedAt is before that day or in the future." })
  }
  const stored = await db.insert(loadoutUsage)
    .values({ machineId, day: body.day, updatedAt: body.updatedAt, rows: body.rows })
    .onConflictDoUpdate({
      target: [loadoutUsage.machineId, loadoutUsage.day],
      set: { updatedAt: sql`excluded.updated_at`, rows: sql`excluded.rows` },
      setWhere: sql`excluded.updated_at > ${loadoutUsage.updatedAt}`,
    })
    .returning({ day: loadoutUsage.day })
  await db.run(sql`DELETE FROM ${loadoutUsage} WHERE rowid IN (SELECT rowid FROM ${loadoutUsage} WHERE ${loadoutUsage.day} < ${first} LIMIT ${CLEANUP_BATCH})`)
  return { stored: stored.length > 0 }
}

export async function workspaceUsage(db: Db, userId: string, workspaceId: string, now = Date.now()) {
  await ownWorkspace(db, userId, workspaceId)
  const days = await db
    .select({ machineId: loadoutUsage.machineId, day: loadoutUsage.day, rows: loadoutUsage.rows })
    .from(loadoutUsage)
    .innerJoin(loadoutMachines, eq(loadoutMachines.id, loadoutUsage.machineId))
    .where(and(eq(loadoutMachines.workspaceId, workspaceId), gte(loadoutUsage.day, usageWindow(now).first)))
    .orderBy(asc(loadoutUsage.day), asc(loadoutUsage.machineId))
  return { rows: days.flatMap((d) => d.rows.map((row) => ({ ...row, day: d.day, machineId: d.machineId }))) }
}
