import { and, eq, isNull } from "drizzle-orm"
import { HTTPError, getRouterParam, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { user } from "../databases/default/auth.ts"
import { loadoutItems, loadoutWorkspaces, organizationTokens, skillTokens } from "../databases/default/loadout.ts"
import { type Db, sha256 } from "./loadout.ts"
import { isMember } from "./access.ts"
import { skillLibrary, skillRelease } from "./skill-library.ts"

const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid skill token for this workspace or skill." })

function bearerHash(authorization: string | null) {
  const match = authorization?.match(/^Bearer (ep_[a-f0-9-]+)$/i)
  if (!match) throw unauthorized()
  return sha256(match[1]!)
}

export async function organizationCliUser(db: Db, authorization: string | null, workspaceId: string, input: OrganizationAction) {
  const [person] = await db.select({ userId: user.id, email: user.email, emailVerified: user.emailVerified })
    .from(organizationTokens)
    .innerJoin(loadoutWorkspaces, eq(loadoutWorkspaces.id, organizationTokens.workspaceId))
    .innerJoin(user, eq(user.id, loadoutWorkspaces.userId))
    .where(and(eq(organizationTokens.tokenHash, await bearerHash(authorization)),
      eq(organizationTokens.workspaceId, workspaceId), isNull(organizationTokens.itemIds)))
  if (!person) throw unauthorized()
  if (["cli-token", "revoke-cli", "agent-token", "revoke-agent"].includes(input.action))
    throw new HTTPError({ status: 403, message: "Manage tokens on the website." })
  return person
}

export async function readAgentRelease(db: Db, authorization: string | null, itemId: string, version: number) {
  if (!itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const [token] = await db.select({ itemIds: organizationTokens.itemIds }).from(organizationTokens)
    .innerJoin(loadoutItems, eq(loadoutItems.workspaceId, organizationTokens.workspaceId))
    .where(and(eq(organizationTokens.tokenHash, await bearerHash(authorization)), eq(loadoutItems.id, itemId)))
  if (!token?.itemIds?.includes(itemId)) throw unauthorized()
  return skillRelease(db, itemId, version)
}

async function personalToken(db: Db, authorization: string | null) {
  const [token] = await db.select({
    workspaceId: skillTokens.workspaceId, itemId: skillTokens.itemId, userId: user.id,
    email: user.email, emailVerified: user.emailVerified,
  }).from(skillTokens)
    .innerJoin(loadoutWorkspaces, eq(loadoutWorkspaces.id, skillTokens.workspaceId))
    .innerJoin(user, eq(user.id, loadoutWorkspaces.userId))
    .where(eq(skillTokens.tokenHash, await bearerHash(authorization)))
  return token
}

export async function skillToken(db: Db, authorization: string | null) {
  const token = await personalToken(db, authorization)
  if (!token) throw unauthorized()
  return token
}

export async function authorizedSkillToken(db: Db, event: H3Event) {
  const token = await skillToken(db, event.req.headers.get("authorization"))
  if (!isMember(token, useServerEnv(event))) throw unauthorized()
  return token
}

export async function readRelease(db: Db, token: Awaited<ReturnType<typeof skillToken>>, itemId: string, version: number) {
  if (!itemId || token.itemId !== itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const library = await skillLibrary(db, token.userId, token.workspaceId)
  const { original } = await library.resolve(itemId)
  const release = await library.releaseAt(original.id, version)
  return { ...release, itemId }
}

export async function requestedRelease(db: Db, event: H3Event) {
  const itemId = getRouterParam(event, "itemId") ?? ""
  const version = Number(getRouterParam(event, "version"))
  const authorization = event.req.headers.get("authorization")
  const token = await personalToken(db, authorization)
  if (!token) return readAgentRelease(db, authorization, itemId, version)
  if (!isMember(token, useServerEnv(event))) throw unauthorized()
  return readRelease(db, token, itemId, version)
}
