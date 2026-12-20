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
  const verify = () => keys.verifyApiKey({ body: { key: token } })
  let result = await verify()
  // Legacy tokens are ep_ followed by two UUIDs. Never retry a rejected plugin-issued token.
  if (!result.valid && token.length === 75) {
    await migrateLegacyToken(db, token)
    result = await verify()
  }
  const { valid, key } = result
  if (!valid || !key) throw unauthorized()
  return { configId: key.configId, referenceId: key.referenceId, metadata: (key.metadata ?? {}) as Token["metadata"] }
}

// Migrations run before the worker switches. Leave old tokens usable and revocable until the new
// worker first sees them. The next release can migrate unused tokens and drop both legacy tables.
async function migrateLegacyToken(db: Db, token: string) {
  const hash = await sha256(token)
  const keyHash = await defaultKeyHasher(token)
  // D1 batches are atomic. Select from the live row so a racing revocation cannot recreate a key.
  await batchQueries(db, [
    () => db.run(sql`INSERT INTO apikey (id, config_id, name, reference_id, prefix, key, enabled,
        rate_limit_enabled, request_count, created_at, updated_at, metadata)
      SELECT t.id, CASE WHEN t.item_ids IS NULL THEN 'cli' ELSE 'agent' END, t.name,
        CASE WHEN t.item_ids IS NULL THEN w.user_id ELSE t.workspace_id END,
        'ep_', ${keyHash}, 1, 0, 0, t.created_at, t.created_at,
        CASE WHEN t.item_ids IS NULL THEN json_object('workspaceId', t.workspace_id)
          ELSE json_object('itemIds', json(t.item_ids)) END
      FROM organization_tokens t JOIN loadout_workspaces w ON w.id = t.workspace_id
      WHERE t.token_hash = ${hash}
      UNION ALL
      SELECT t.id, 'skill', NULL, w.user_id, 'ep_', ${keyHash}, 1, 0, 0, t.created_at, t.created_at,
        json_object('workspaceId', t.workspace_id, 'itemId', t.item_id)
      FROM skill_tokens t JOIN loadout_workspaces w ON w.id = t.workspace_id
      WHERE t.token_hash = ${hash}`),
    () => db.delete(organizationTokens).where(eq(organizationTokens.tokenHash, hash)),
    () => db.delete(skillTokens).where(eq(skillTokens.tokenHash, hash)),
  ])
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
