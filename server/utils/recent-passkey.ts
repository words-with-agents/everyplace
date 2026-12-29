import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import type { GenericEndpointContext } from "better-auth"
import { and, eq, gt } from "drizzle-orm"
import { HTTPError } from "h3"
import { passkey, verification } from "../databases/default/auth.ts"
import { PASSKEY_CHECK_NEEDED } from "../../shared/recent-passkey.ts"
import type { Db } from "./everyplace.ts"

/** How long a passkey check counts. It is one row of `verification`, which Better Auth deletes after this time. */
const RECENT_MS = 5 * 60 * 1000

const checkOf = (sessionId: string) => `passkey-check:${sessionId}`

/** Keeps that the person just used a passkey in this session. Better Auth does not write in a session how it was opened. */
export const keepPasskeyCheck = (ctx: GenericEndpointContext, sessionId: string) =>
  ctx.context.internalAdapter.createVerificationValue({ identifier: checkOf(sessionId), value: "", expiresAt: new Date(Date.now() + RECENT_MS) })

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

/** Somebody who has a passkey uses it before they add or remove one. The first one needs only the session, because the account has nothing yet that proves more. */
export const guardPasskeys = (db: Db) => createAuthMiddleware(async ctx => {
  if (!["/passkey/generate-register-options", "/passkey/verify-registration", "/passkey/delete-passkey"].includes(ctx.path)) return
  const session = await getSessionFromCtx(ctx)
  if (session && await passkeyStep(db, session.session) === "check")
    throw new APIError("FORBIDDEN", { code: PASSKEY_CHECK_NEEDED, message: "Confirm this with one of your passkeys first." })
})
