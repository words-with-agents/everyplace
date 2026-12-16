import { and, eq, gt, isNull, notExists, exists, lte } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OperationContext } from "vite-hub/operations"
import { user } from "../databases/default/auth.ts"
import { consoleLinks } from "../databases/default/everyplace.ts"
import { type Db, newId } from "./everyplace.ts"

export function verifiedCaller({ access, user: caller }: OperationContext) {
  if (access.via !== "console" || !caller?.id || caller.emailVerified !== true || !caller.email)
    throw new HTTPError({ status: 403, message: "Sign in to ViteHub Console with a verified email." })
  return { id: caller.id, email: caller.email.toLowerCase() }
}

export async function consoleLink(db: Db, userId: string) {
  const [link] = await db.select().from(consoleLinks).where(eq(consoleLinks.userId, userId))
  if (!link || (!link.consoleId && link.expiresAt <= Date.now())) return null
  return { id: link.id, email: link.consoleEmail, connected: !!link.consoleId, expiresAt: link.expiresAt }
}

export async function requestConsoleLink(db: Db, userId: string, consoleEmail: string) {
  const [owner] = await db.select().from(user).where(and(eq(user.id, userId), eq(user.emailVerified, true)))
  if (!owner || owner.email === consoleEmail)
    throw new HTTPError({ status: 403, message: "Use a verified account and a different Console email." })
  const now = Date.now()
  const invitation = { id: newId("cl_"), userId, userEmail: owner.email, consoleEmail, expiresAt: now + 600_000 }
  const [created] = await db.insert(consoleLinks).values(invitation).onConflictDoUpdate({
    target: consoleLinks.userId,
    set: invitation,
    setWhere: and(isNull(consoleLinks.consoleId), lte(consoleLinks.expiresAt, now)),
  }).returning()
  if (!created) throw new HTTPError({ status: 409, message: "Cancel the existing link first." })
  return invitation
}

export async function acceptConsoleLink(db: Db, context: OperationContext, email: string) {
  const caller = verifiedCaller(context)
  const [linked] = await db.update(consoleLinks).set({ consoleId: caller.id }).where(and(
    eq(consoleLinks.userEmail, email), eq(consoleLinks.consoleEmail, caller.email),
    isNull(consoleLinks.consoleId), gt(consoleLinks.expiresAt, Date.now()),
    exists(db.select().from(user).where(and(eq(user.id, consoleLinks.userId), eq(user.email, email), eq(user.emailVerified, true)))),
    notExists(db.select().from(user).where(and(eq(user.email, caller.email), eq(user.emailVerified, true)))),
    notExists(db.select().from(consoleLinks).where(eq(consoleLinks.consoleId, caller.id))),
  )).returning({ id: consoleLinks.id })
  if (!linked) throw new HTTPError({ status: 403, message: "Check the pending request and both verified email addresses in Settings, under Sign-in." })
  return { linked: true }
}

export async function revokeConsoleLink(db: Db, userId: string, id: string) {
  await db.delete(consoleLinks).where(and(eq(consoleLinks.userId, userId), eq(consoleLinks.id, id)))
}
