import { and, eq, ne } from "drizzle-orm"
import { HTTPError } from "h3"
import { account, authSchema, passkey, session as sessions } from "../databases/default/auth.ts"
import type { Db } from "./everyplace.ts"
import { forgetPasskeyChecks } from "./recent-passkey.ts"
import { disconnectAll } from "./services.ts"

/** How long after signing in a person may say that they lost their passkeys. A session never changes when it was opened. */
const SIGNED_IN_MS = 5 * 60 * 1000

/**
 * Removes the passkeys of somebody who cannot use them any more, and with them everything that a passkey let in: their
 * services, their assistants and their other browsers. The passkeys go last, so a service that is still connected keeps them.
 */
export async function removeLostPasskeys(db: Db, { id, userId, createdAt }: { id: string; userId: string; createdAt: Date }, keys: () => string) {
  const [provider] = await db.select({ id: account.id }).from(account).where(eq(account.userId, userId)).limit(1)
  if (!provider) throw new HTTPError({ status: 409, message: "A passkey is the only way into this account, so Everyplace keeps it. Write to hello@everyplace.dev if you lost it." })
  if (createdAt.getTime() < Date.now() - SIGNED_IN_MS) throw new HTTPError({ status: 403, message: "Sign in again first. Nothing happened yet.", data: { signIn: true } })

  await forgetPasskeyChecks(db, eq(sessions.userId, userId))
  await db.delete(sessions).where(and(eq(sessions.userId, userId), ne(sessions.id, id)))
  for (const access of [authSchema.oauthConsent, authSchema.oauthAccessToken, authSchema.oauthRefreshToken]) await db.delete(access).where(eq(access.userId, userId))
  const result = await disconnectAll(db, userId, keys)
  if (!result.failed.length) await db.delete(passkey).where(eq(passkey.userId, userId))
  return result
}
