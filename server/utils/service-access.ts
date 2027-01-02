import { and, eq, gt } from "drizzle-orm"
import { HTTPError } from "h3"
import { createLocalJWKSet, jwtVerify } from "jose"
import { jwks, oauthConsent, session, user } from "../databases/default/auth.ts"
import { everyplaceMachines, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { isAllowedMember, parseMembers } from "./access.ts"
import { REMOVED_COMPUTER_MESSAGE, SKILLS_ONLY_MESSAGE } from "./device-inline.ts"
import type { Db } from "./everyplace.ts"
import { machineWhere } from "./machine-keys.ts"
import { ASK_SCOPE, READ_SCOPE } from "../../shared/service-scope.ts"

/** Who asks the vault for something: the token of a session in a browser, the access token of an assistant, or the `Authorization` header of a paired computer. Never only the id of a person, because anybody can write that. */
export type Caller = { session: string } | { token: string } | { computer: string }

/** What one person lets one client do in their online services. */
export interface Permission { read: boolean; ask: boolean }

/** Better Auth keeps this list as text inside the JSON of its column. */
const granted = (scopes: string[] | string): string[] => typeof scopes === "string" ? JSON.parse(scopes) : scopes

/** A token can outlive a change to the client's consent, so both need the permission. */
export async function clientPermission(db: Db, userId: string, clientId: string, scopes: readonly string[]): Promise<Permission> {
  const consents = await db.select({ scopes: oauthConsent.scopes }).from(oauthConsent).where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId)))
  const has = (scope: string) => scopes.includes(scope) && consents.length > 0 && consents.every(consent => granted(consent.scopes).includes(scope))
  const ask = has(ASK_SCOPE)
  return { ask, read: ask || has(READ_SCOPE) }
}

/** Takes the permissions for online services from every assistant of a person, and leaves the others. */
export async function endPermissions(db: Db, userId: string) {
  const consents = await db.select({ id: oauthConsent.id, scopes: oauthConsent.scopes }).from(oauthConsent).where(eq(oauthConsent.userId, userId))
  for (const { id, scopes } of consents) {
    const left = JSON.stringify(granted(scopes).filter(scope => scope !== READ_SCOPE && scope !== ASK_SCOPE))
    await db.update(oauthConsent).set({ scopes: left as never }).where(eq(oauthConsent.id, id))
  }
}

const unknown = () => new HTTPError({ status: 401, message: "Sign in to Everyplace again." })

/** The person behind a call, and what the caller may do for them. Only a browser has a `session`, where the person decides. */
export async function whoCalls({ db, origin, members }: { db: Db; origin: string; members: () => string }, caller: Caller): Promise<{ userId: string; session?: { id: string; userId: string }; may: Permission }> {
  if ("session" in caller) {
    const [found] = await db.select({ id: session.id, userId: session.userId }).from(session)
      .where(and(eq(session.token, caller.session), gt(session.expiresAt, new Date()))).limit(1)
    if (!found) throw unknown()
    return { userId: found.userId, session: found, may: { read: true, ask: true } }
  }
  if ("computer" in caller) {
    const [found] = await db.select({ skillsOnly: everyplaceMachines.skillsOnly, userId: user.id, email: user.email, emailVerified: user.emailVerified })
      .from(everyplaceMachines)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
      .innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
      .where(await machineWhere(caller.computer))
    if (!found) throw new HTTPError({ status: 401, message: REMOVED_COMPUTER_MESSAGE })
    if (found.skillsOnly) throw new HTTPError({ status: 403, message: SKILLS_ONLY_MESSAGE })
    // A session and an assistant pass this check on their way in. Nothing checks a computer before this.
    if (!isAllowedMember(found, parseMembers(members()))) throw new HTTPError({ status: 403, message: "Account unavailable." })
    return { userId: found.userId, may: { read: true, ask: false } }
  }
  const keys = await db.select({ id: jwks.id, publicKey: jwks.publicKey, alg: jwks.alg }).from(jwks)
  const { payload } = await jwtVerify(caller.token, createLocalJWKSet({ keys: keys.map(({ id, publicKey, alg }) => ({ ...JSON.parse(publicKey), kid: id, alg: alg ?? "EdDSA" })) }), {
    issuer: `${origin}/api/auth`, audience: `${origin}/mcp`, requiredClaims: ["exp", "sub"], clockTolerance: 30,
  }).catch(() => { throw unknown() })
  const clientId = payload.azp ?? payload.client_id, scopes = typeof payload.scope === "string" ? payload.scope.split(" ") : []
  if (typeof clientId !== "string") throw unknown()
  return { userId: payload.sub!, may: await clientPermission(db, payload.sub!, clientId, scopes) }
}
