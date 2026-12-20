import { defaultKeyHasher } from "@better-auth/api-key"
import { and, eq, exists, sql } from "drizzle-orm"
import { HTTPError, getRouterParam, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { organization, user } from "../databases/default/auth.ts"
import { everyplaceItems, everyplaceWorkspaces, organizationTokens, skillGrants, skillTokens } from "../databases/default/everyplace.ts"
import { type Db, batchQueries, etagMatches } from "./everyplace.ts"
import { EP_TOKEN, type MachineKeys } from "./machine-keys.ts"
import { bearerToken, sha256 } from "./tokens.ts"
import { isMember } from "./access.ts"
import { skillRelease } from "./skill-library.ts"

const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid skill token for this profile or skill." })

type Token = { configId: string; referenceId: string; metadata: { workspaceId?: string; itemId?: string | null; itemIds?: string[] } }

/** The API key of an `Authorization: Bearer ep_...` header: a CLI, skill or agent token. */
async function verifiedToken(db: Db, keys: MachineKeys, authorization: string | null): Promise<Token> {
  const token = bearerToken(authorization, EP_TOKEN)
  if (!token) throw unauthorized()
  const { valid, key } = await keys.verifyApiKey({ body: { key: token } })
  if (valid && key) return { configId: key.configId, referenceId: key.referenceId, metadata: (key.metadata ?? {}) as Token["metadata"] }
  return legacyToken(db, keys, token)
}

// Remove with the migration that moves the rows left in `organization_tokens` and `skill_tokens` and drops both: only
// a token minted by the release before the api-key plugin, after its migration ran, is still found here.
async function legacyToken(db: Db, keys: MachineKeys, token: string): Promise<Token> {
  const hash = await sha256(token)
  const [organizationRows, skillRows] = await batchQueries(db, [
    () => db.select({ workspaceId: organizationTokens.workspaceId, userId: everyplaceWorkspaces.userId, itemIds: organizationTokens.itemIds })
      .from(organizationTokens).innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, organizationTokens.workspaceId))
      .where(eq(organizationTokens.tokenHash, hash)),
    () => db.select({ workspaceId: skillTokens.workspaceId, userId: everyplaceWorkspaces.userId, itemId: skillTokens.itemId })
      .from(skillTokens).innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, skillTokens.workspaceId))
      .where(eq(skillTokens.tokenHash, hash)),
  ] as const)
  const [org] = organizationRows
  const [skill] = skillRows
  if (org?.itemIds) return { configId: "agent", referenceId: org.workspaceId, metadata: { itemIds: org.itemIds } }
  if (org) {
    // The organization plugin authenticates the bearer again. Move late CLI keys before it does,
    // selecting from the live row so a concurrent revocation cannot recreate a key.
    const keyHash = await defaultKeyHasher(token)
    await batchQueries(db, [
      () => db.run(sql`INSERT INTO apikey (id, config_id, name, reference_id, prefix, key, enabled,
          rate_limit_enabled, request_count, created_at, updated_at, metadata)
        SELECT id, 'cli', name, ${org.userId}, 'ep_', ${keyHash}, 1, 0, 0, created_at, created_at,
          json_object('workspaceId', workspace_id)
        FROM organization_tokens WHERE token_hash = ${hash} AND item_ids IS NULL`),
      () => db.delete(organizationTokens).where(eq(organizationTokens.tokenHash, hash)),
    ])
    const { valid, key } = await keys.verifyApiKey({ body: { key: token, configId: "cli" } })
    if (!valid || !key) throw unauthorized()
    return { configId: key.configId, referenceId: key.referenceId, metadata: key.metadata as Token["metadata"] }
  }
  if (skill) return { configId: "skill", referenceId: skill.userId, metadata: { workspaceId: skill.workspaceId, itemId: skill.itemId } }
  throw unauthorized()
}

/**
 * The owner of the token's profile, when the token's user still owns it, it is `workspaceId` when given, and it still
 * holds `itemId` when given.
 */
async function profileOwner(db: Db, token: Token, workspaceId?: string, itemId?: string | null) {
  const id = token.metadata.workspaceId
  if (!id || (workspaceId !== undefined && id !== workspaceId)) throw unauthorized()
  const [person] = await db.select({ workspaceId: everyplaceWorkspaces.id, userId: user.id, email: user.email, emailVerified: user.emailVerified })
    .from(everyplaceWorkspaces).innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(and(eq(everyplaceWorkspaces.id, id), eq(everyplaceWorkspaces.userId, token.referenceId), itemId ? exists(
      db.select({ id: everyplaceItems.id }).from(everyplaceItems)
        .where(and(eq(everyplaceItems.id, itemId), eq(everyplaceItems.workspaceId, everyplaceWorkspaces.id))),
    ) : undefined))
  if (!person) throw unauthorized()
  return person
}

export async function organizationCliUser(db: Db, keys: MachineKeys, authorization: string | null, workspaceId: string | undefined, input: OrganizationAction) {
  const token = await verifiedToken(db, keys, authorization)
  if (token.configId !== "cli") throw unauthorized()
  const person = await profileOwner(db, token, workspaceId)
  if (["cli-token", "revoke-cli", "agent-token", "revoke-agent"].includes(input.action))
    throw new HTTPError({ status: 403, message: "Manage tokens on the website." })
  return person
}

export async function authorizedOrganizationToken(db: Db, keys: MachineKeys, event: H3Event, input: OrganizationAction, workspaceId?: string) {
  const token = await organizationCliUser(db, keys, event.req.headers.get("authorization"), workspaceId, input)
  if (!isMember(token, useServerEnv(event))) throw new HTTPError({ status: 403 })
  return token
}

/** The skill `ref` names, when it is in the agent token's organization and among its skills. */
async function agentSkill(db: Db, token: Token, ref: string | { slug: string; name: string }) {
  if (token.configId !== "agent") throw unauthorized()
  const match = typeof ref === "string" ? eq(everyplaceItems.id, ref)
    : and(eq(organization.slug, ref.slug), eq(everyplaceItems.name, ref.name))
  const [item] = await db.select({ id: everyplaceItems.id }).from(everyplaceItems)
    .innerJoin(organization, eq(organization.id, everyplaceItems.workspaceId))
    .where(and(eq(everyplaceItems.workspaceId, token.referenceId), eq(everyplaceItems.kind, "skill"), match))
  if (!item || !token.metadata.itemIds?.includes(item.id)) throw unauthorized()
  return item.id
}

export async function readAgentRelease(db: Db, keys: MachineKeys, authorization: string | null, ref: string | { slug: string; name: string }, version: number) {
  if (!ref || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  return skillRelease(db, await agentSkill(db, await verifiedToken(db, keys, authorization), ref), version)
}

async function personalToken(db: Db, token: Token) {
  if (token.configId !== "skill") throw unauthorized()
  const itemId = token.metadata.itemId ?? null
  return { ...await profileOwner(db, token, undefined, itemId), itemId }
}

export async function skillToken(db: Db, keys: MachineKeys, authorization: string | null) {
  return personalToken(db, await verifiedToken(db, keys, authorization))
}

export async function authorizedSkillToken(db: Db, keys: MachineKeys, event: H3Event) {
  const token = await skillToken(db, keys, event.req.headers.get("authorization"))
  if (!isMember(token, useServerEnv(event))) throw unauthorized()
  return token
}

export async function readRelease(db: Db, token: Awaited<ReturnType<typeof skillToken>>, itemId: string, version: number) {
  if (!itemId || token.itemId !== itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const [row] = await db.select({
    id: everyplaceItems.id,
    grantId: everyplaceItems.grantId,
    originalId: skillGrants.itemId,
  }).from(everyplaceItems)
    .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
    .where(and(eq(everyplaceItems.workspaceId, token.workspaceId), eq(everyplaceItems.kind, "skill"), eq(everyplaceItems.id, itemId)))
  if (!row || (row.grantId && !row.originalId)) throw new HTTPError({ status: 404, message: "Skill or release unavailable." })
  const release = await skillRelease(db, row.originalId ?? row.id, version)
  return { ...release, itemId }
}

export async function requestedRelease(db: Db, keys: MachineKeys, event: H3Event) {
  const itemId = getRouterParam(event, "itemId") ?? ""
  const version = Number(getRouterParam(event, "version"))
  if (!itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const token = await verifiedToken(db, keys, event.req.headers.get("authorization"))
  if (token.configId === "agent") return skillRelease(db, await agentSkill(db, token, itemId), version)
  const person = await personalToken(db, token)
  if (!isMember(person, useServerEnv(event))) throw unauthorized()
  return readRelease(db, person, itemId, version)
}

export function releaseResponse<T>(event: H3Event, digest: string, body: T) {
  const etag = `"${digest}"`
  event.res.headers.set("cache-control", "private, no-store")
  event.res.headers.set("etag", etag)
  if (etagMatches(event.req.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: { "cache-control": "private, no-store", etag } })
  }
  return body
}
