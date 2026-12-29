import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import type { PasskeyOptions } from "@better-auth/passkey"
import { and, eq, gt, inArray, ne, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import { passkey, session as sessions, verification } from "../databases/default/auth.ts"
import { PASSKEY_CHECK_NEEDED, PASSKEY_OF_ANOTHER_ACCOUNT } from "../../shared/recent-passkey.ts"
import type { Db } from "./everyplace.ts"

/** How long a passkey check counts. It is one row of `verification` per session. An expired one stays until the next check in that session, or until Better Auth clears them. */
const RECENT_MS = 5 * 60 * 1000

const checkOf = (sessionId: string) => `passkey-check:${sessionId}`

/** Keeps that the person just used a passkey in this session. Better Auth does not write in a session how it was opened. */
export async function keepPasskeyCheck(db: Db, sessionId: string) {
  const identifier = checkOf(sessionId), expiresAt = new Date(Date.now() + RECENT_MS)
  await db.insert(verification).values({ id: identifier, identifier, value: "", expiresAt })
    .onConflictDoUpdate({ target: verification.id, set: { expiresAt } })
}

/** What the person has to do with a passkey first, or `undefined` when they used one in this session in the last minutes. */
async function passkeyStep(db: Db, session: { id: string; userId: string }) {
  const [checked] = await db.select({ id: verification.id }).from(verification)
    .where(and(eq(verification.identifier, checkOf(session.id)), gt(verification.expiresAt, new Date()))).limit(1)
  if (checked) return
  const [owned] = await db.select({ id: passkey.id }).from(passkey).where(eq(passkey.userId, session.userId)).limit(1)
  return owned ? "check" : "add"
}

/** Refuses what only the person may decide until they use their passkey. */
export async function requireRecentPasskey(db: Db, session: { id: string; userId: string }) {
  const step = await passkeyStep(db, session)
  if (step) throw new HTTPError({
    status: 403,
    message: step === "check" ? "Confirm this with your passkey first. Nothing happened yet."
      : "You need a passkey for this, and you don’t have one yet. You make one here, with the fingerprint, face or code that unlocks your device. Nothing happened yet.",
    data: { passkey: step },
  })
}

/** Somebody who has a passkey uses it before they add, rename or remove one. The first one needs only the session, because the account has nothing yet that proves more. */
export const guardPasskeys = (db: Db) => createAuthMiddleware(async ctx => {
  if (!["/passkey/generate-register-options", "/passkey/verify-registration", "/passkey/update-passkey", "/passkey/delete-passkey"].includes(ctx.path)) return
  const session = await getSessionFromCtx(ctx)
  if (session && await passkeyStep(db, session.session) === "check")
    throw new APIError("FORBIDDEN", { code: PASSKEY_CHECK_NEEDED, message: "Confirm this with one of your passkeys first." })
})

/** Better Auth runs registration.afterVerification before saving the passkey. Count only successful registrations. */
export const afterPasskeyChange = (db: Db) => createAuthMiddleware(async ctx => {
  if (ctx.context.returned instanceof APIError) return
  if (ctx.path === "/passkey/verify-registration") {
    if (ctx.context.session) await keepPasskeyCheck(db, ctx.context.session.session.id)
    return
  }
  // Another session may have used the removed passkey.
  if (ctx.path !== "/passkey/delete-passkey") return
  const session = await getSessionFromCtx(ctx)
  if (!session) return
  const others = and(eq(sessions.userId, session.user.id), ne(sessions.id, session.session.id))
  await db.delete(verification).where(inArray(verification.identifier, db.select({ identifier: sql<string>`${checkOf("")} || ${sessions.id}` }).from(sessions).where(others)))
  // With no passkey left, an old session could otherwise enroll a replacement without another sign-in.
  const [remaining] = await db.select({ id: passkey.id }).from(passkey).where(eq(passkey.userId, session.user.id)).limit(1)
  if (!remaining) await db.delete(sessions).where(others)
})

/**
 * Refuses the passkey of another account while somebody is signed in. Better Auth asks the browser only for passkeys of
 * this account, but it takes any that comes back and signs its owner in, below the page of the first person.
 */
export const refuseOtherPasskeys = (db: Db): NonNullable<PasskeyOptions["authentication"]>["afterVerification"] => async ({ ctx, clientData }) => {
  const session = await getSessionFromCtx(ctx)
  if (!session) return
  const own = await db.select({ credential: passkey.credentialID }).from(passkey).where(eq(passkey.userId, session.user.id))
  // Without a passkey of their own there was nothing to limit, so this is a sign-in to another account.
  if (own.length && !own.some(({ credential }) => credential === clientData.id))
    throw new APIError("FORBIDDEN", { code: PASSKEY_OF_ANOTHER_ACCOUNT, message: "This passkey belongs to another account, so nothing happened. Use one of the account you are signed in to." })
}
