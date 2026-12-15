import { and, eq, isNull } from "drizzle-orm"
import { HTTPError, getRouterParam, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { organization, user } from "../databases/default/auth.ts"
import { everyplaceItems, everyplaceWorkspaces, organizationTokens, skillTokens } from "../databases/default/everyplace.ts"
import { type Db, sha256 } from "./everyplace.ts"
import { isMember } from "./access.ts"
import { skillLibrary, skillRelease } from "./skill-library.ts"

const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid skill token for this workspace or skill." })

function bearerHash(authorization: string | null) {
  const match = authorization?.match(/^Bearer (ep_[a-f0-9-]+)$/i)
  if (!match) throw unauthorized()
  return sha256(match[1]!)
}

export async function organizationCliUser(db: Db, authorization: string | null, workspaceId: string | undefined, input: OrganizationAction) {
  const [person] = await db.select({ workspaceId: organizationTokens.workspaceId, userId: user.id, email: user.email, emailVerified: user.emailVerified })
    .from(organizationTokens)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, organizationTokens.workspaceId))
    .innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(and(eq(organizationTokens.tokenHash, await bearerHash(authorization)),
      workspaceId === undefined ? undefined : eq(organizationTokens.workspaceId, workspaceId), isNull(organizationTokens.itemIds)))
  if (!person) throw unauthorized()
  if (["cli-token", "revoke-cli", "agent-token", "revoke-agent"].includes(input.action))
    throw new HTTPError({ status: 403, message: "Manage tokens on the website." })
  return person
}

export async function authorizedOrganizationToken(db: Db, event: H3Event, input: OrganizationAction, workspaceId?: string) {
  const token = await organizationCliUser(db, event.req.headers.get("authorization"), workspaceId, input)
  if (!isMember(token, useServerEnv(event))) throw new HTTPError({ status: 403 })
  return token
}

async function agentTokenByHash(db: Db, hash: string, ref: string | { slug: string; name: string }) {
  const match = typeof ref === "string" ? eq(everyplaceItems.id, ref)
    : and(eq(organization.slug, ref.slug), eq(everyplaceItems.name, ref.name))
  const [token] = await db.select({ itemId: everyplaceItems.id, itemIds: organizationTokens.itemIds }).from(organizationTokens)
    .innerJoin(organization, eq(organization.id, organizationTokens.workspaceId))
    .innerJoin(everyplaceItems, eq(everyplaceItems.workspaceId, organization.id))
    .where(and(eq(organizationTokens.tokenHash, hash), eq(everyplaceItems.kind, "skill"), match))
  return token
}

export async function readAgentRelease(db: Db, authorization: string | null, ref: string | { slug: string; name: string }, version: number) {
  if (!ref || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const token = await agentTokenByHash(db, await bearerHash(authorization), ref)
  if (!token?.itemIds?.includes(token.itemId)) throw unauthorized()
  return skillRelease(db, token.itemId, version)
}

async function personalTokenByHash(db: Db, hash: string) {
  const [token] = await db.select({
    workspaceId: skillTokens.workspaceId, itemId: skillTokens.itemId, userId: user.id,
    email: user.email, emailVerified: user.emailVerified,
  }).from(skillTokens)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, skillTokens.workspaceId))
    .innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(eq(skillTokens.tokenHash, hash))
  return token
}

export async function skillToken(db: Db, authorization: string | null) {
  const token = await personalTokenByHash(db, await bearerHash(authorization))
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
  const library = await skillLibrary(db, token.userId, token.workspaceId, { email: token.email, emailVerified: token.emailVerified })
  const { original } = await library.resolve(itemId)
  const release = await library.releaseAt(original.id, version)
  return { ...release, itemId }
}

export async function requestedRelease(db: Db, event: H3Event) {
  const itemId = getRouterParam(event, "itemId") ?? ""
  const version = Number(getRouterParam(event, "version"))
  if (!itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const hash = await bearerHash(event.req.headers.get("authorization"))
  const [token, agentToken] = await Promise.all([
    personalTokenByHash(db, hash),
    agentTokenByHash(db, hash, itemId),
  ])
  if (token) {
    if (!isMember(token, useServerEnv(event))) throw unauthorized()
    return readRelease(db, token, itemId, version)
  }
  if (!agentToken?.itemIds?.includes(agentToken.itemId)) throw unauthorized()
  return skillRelease(db, agentToken.itemId, version)
}
