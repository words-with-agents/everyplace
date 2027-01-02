import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api"
import type { PasskeyOptions } from "@better-auth/passkey"
import { and, eq, gt, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm"
import { HTTPError } from "h3"
import { passkey, session as sessions, verification } from "../databases/default/auth.ts"
import { services } from "../databases/default/everyplace.ts"
import { PASSKEY_CHECK_NEEDED, PASSKEY_OF_ANOTHER_ACCOUNT } from "../../shared/recent-passkey.ts"
import { ASK_SCOPE } from "../../shared/service-scope.ts"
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

/** Forgets the passkey checks of these sessions. Call it before the sessions go. */
export async function forgetPasskeyChecks(db: Db, ofSessions: SQL | undefined) {
  await db.delete(verification).where(inArray(verification.identifier, db.select({ identifier: sql<string>`${checkOf("")} || ${sessions.id}` }).from(sessions).where(ofSessions)))
}

/** What the person has to do with a passkey first, or `undefined` when they used one in this session in the last minutes. */
async function passkeyStep(db: Db, session: { id: string; userId: string }) {
  const [checked] = await db.select({ id: verification.id }).from(verification)
    .where(and(eq(verification.identifier, checkOf(session.id)), gt(verification.expiresAt, new Date()))).limit(1)
  if (checked) return
  const [owned] = await db.select({ id: passkey.id }).from(passkey).where(eq(passkey.userId, session.userId)).limit(1)
  return owned ? "check" : "add"
}

const steps = {
  check: "Confirm this with your passkey first.",
  add: "You need a passkey for this, and you don’t have one yet. You make one here, with the fingerprint, face or code that unlocks your device.",
}

/** Refuses what only the person may decide until they use their passkey. */
export async function requireRecentPasskey(db: Db, session: { id: string; userId: string }) {
  const passkey = await passkeyStep(db, session)
  if (passkey) throw new HTTPError({ status: 403, message: `${steps[passkey]} Nothing happened yet.`, data: { passkey } })
}

const hasServices = async (db: Db, userId: string) =>
  (await db.select({ id: services.id }).from(services).where(and(eq(services.userId, userId), isNotNull(services.tools))).limit(1)).length > 0

/**
 * A computer that syncs more than skills can read the services of its owner, so somebody who has services uses a passkey
 * before they let one in. Outside a browser there is no `session`, and nobody can use one.
 */
export async function requirePasskeyForComputer(db: Db, switched: string | undefined, userId: string, session?: { id: string; userId: string }) {
  if (switched !== "on" || !await hasServices(db, userId)) return
  if (!session) throw new HTTPError({ status: 403, message: "This needs a passkey, because this account has online services. Turn off Skills only in the settings of the computer, in Everyplace." })
  await requireRecentPasskey(db, session)
}

type Answer = { accept?: unknown; scope?: unknown; oauth_query?: unknown; update?: { scopes?: unknown } }

/** Whether an assistant with these permissions uses online services: it may ask for changes, or the person has services, which every assistant may read where they allowed it. */
async function usesServices(db: Db, userId: string, scopes: string[]) {
  return scopes.includes(ASK_SCOPE) || hasServices(db, userId)
}

/**
 * Whether an assistant that signs in again shows its page, where the person uses their passkey, or gets its access at once. One that
 * keeps its access by renewing it never comes here.
 */
export const showsPage = (db: Db) => async ({ user, session, scopes }: { user: { id: string }; session: { id: string; userId: string }; scopes: string[] }) =>
  await usesServices(db, user.id, scopes) && await passkeyStep(db, session) !== undefined

/** Whether this answer lets an assistant use online services. Better Auth has not checked the body yet. */
async function letsIn(db: Db, userId: string, path: string, body?: Answer) {
  if (path === "/oauth2/update-consent") return Array.isArray(body?.update?.scopes) && body.update.scopes.includes(ASK_SCOPE)
  if (path !== "/oauth2/consent" || body?.accept !== true) return false
  return usesServices(db, userId, String(body.scope ?? new URLSearchParams(String(body.oauth_query)).get("scope")).split(" "))
}

/**
 * Somebody who has a passkey uses one before they add, rename or remove one. While connected services are on, a person also uses
 * one before they let an assistant use them. The first one needs only the session, because the account has nothing yet that proves more.
 */
export const guardPasskeys = (db: Db, services: boolean) => createAuthMiddleware(async ctx => {
  if (!["/oauth2/consent", "/oauth2/update-consent", "/passkey/generate-register-options", "/passkey/verify-registration", "/passkey/update-passkey", "/passkey/delete-passkey"].includes(ctx.path)) return
  const session = await getSessionFromCtx(ctx)
  if (ctx.path.startsWith("/oauth2/")) {
    const passkey = services && session && await letsIn(db, session.user.id, ctx.path, ctx.body) && await passkeyStep(db, session.session)
    if (passkey) throw new APIError("FORBIDDEN", { code: PASSKEY_CHECK_NEEDED, message: steps[passkey], passkey })
    return
  }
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
  await forgetPasskeyChecks(db, others)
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
