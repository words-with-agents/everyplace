import { sql } from "drizzle-orm"
import { session } from "../databases/default/auth.ts"
import type { Db } from "./everyplace.ts"

/** Better Auth never deletes expired sessions, so each sign-in removes a batch of them. */
export async function sweepExpiredSessions(db: Db, now = Date.now()) {
  await db.delete(session).where(sql`rowid IN (SELECT rowid FROM ${session} WHERE ${session.expiresAt} < ${now} LIMIT 100)`)
}
