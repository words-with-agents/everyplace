import { and, eq, exists, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm"
import { defaultKeyHasher } from "@better-auth/api-key"
import { HTTPError, getRouterParam, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"
import type { OrganizationAction } from "../../shared/organizations.ts"
import { apikey, organization, user } from "../databases/default/auth.ts"
import { everyplaceItems, everyplaceWorkspaces, skillGrants, skillReleases as releases } from "../databases/default/everyplace.ts"
import { type Db, etagMatches } from "./everyplace.ts"
import { EP_TOKEN, type MachineKeys } from "./machine-keys.ts"
import { bearerToken } from "./tokens.ts"
import { isMember } from "./access.ts"
import { releasePayloadColumns, skillRelease } from "./skill-library.ts"

const unauthorized = () => new HTTPError({ status: 401, message: "Use a valid skill token for this profile or skill." })
const missing = () => new HTTPError({ status: 404, message: "Skill or release unavailable." })

type Token = { configId: string; referenceId: string; metadata: { workspaceId?: string; itemId?: string | null; itemIds?: string[] } }

function parseMetadata(raw: unknown): Token["metadata"] {
  if (!raw) return {}
  if (typeof raw === "string") {
    try { return (JSON.parse(raw) ?? {}) as Token["metadata"] } catch { return {} }
  }
  return raw as Token["metadata"]
}

const usableEpKey = (hashed: string, config: SQL, now: number) => and(
  eq(apikey.key, hashed),
  config,
  sql`${apikey.enabled} is not false`,
  or(isNull(apikey.expiresAt), gte(apikey.expiresAt, new Date(now))),
)

const tokenWorkspace = sql<string | null>`json_extract(${apikey.metadata}, '$.workspaceId')`
const tokenItem = sql<string | null>`json_extract(${apikey.metadata}, '$.itemId')`

/** Fallback to Better Auth's verifyApiKey when a key carries a `remaining` quota so usage still decrements. */
async function verifiedToken(keys: MachineKeys, authorization: string | null): Promise<Token> {
  const token = bearerToken(authorization, EP_TOKEN)
  if (!token) throw unauthorized()
  const { valid, key } = await keys.verifyApiKey({ body: { key: token } })
  if (!valid || !key) throw unauthorized()
  return { configId: key.configId, referenceId: key.referenceId, metadata: (key.metadata ?? {}) as Token["metadata"] }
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
  const raw = bearerToken(authorization, EP_TOKEN)
  if (!raw) throw unauthorized()
  const [row] = await db.select({
    remaining: apikey.remaining,
    workspaceId: everyplaceWorkspaces.id,
    userId: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
  }).from(apikey)
    .leftJoin(everyplaceWorkspaces, and(eq(everyplaceWorkspaces.id, tokenWorkspace), eq(everyplaceWorkspaces.userId, apikey.referenceId)))
    .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(usableEpKey(await defaultKeyHasher(raw), eq(apikey.configId, "cli"), Date.now()))
  if (!row) throw unauthorized()
  let person: { workspaceId: string; userId: string; email: string; emailVerified: boolean }
  if (row.remaining !== null) {
    const token = await verifiedToken(keys, authorization)
    if (token.configId !== "cli") throw unauthorized()
    person = await profileOwner(db, token, workspaceId)
  } else {
    if (!row.workspaceId || (workspaceId !== undefined && row.workspaceId !== workspaceId) || !row.userId || row.email === null || row.emailVerified === null)
      throw unauthorized()
    person = { workspaceId: row.workspaceId, userId: row.userId, email: row.email, emailVerified: row.emailVerified }
  }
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

export async function readAgentRelease(db: Db, keys: MachineKeys, authorization: string | null, ref: string | { slug: string; name: string }, version: number, ifNoneMatch?: string | null) {
  if (!ref || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const raw = bearerToken(authorization, EP_TOKEN)
  if (!raw) throw unauthorized()
  const match = typeof ref === "string" ? eq(everyplaceItems.id, ref)
    : and(eq(organization.slug, ref.slug), eq(everyplaceItems.name, ref.name))
  const [row] = await db.select({
    remaining: apikey.remaining,
    metadata: apikey.metadata,
    orgId: organization.id,
    matchedItemId: everyplaceItems.id,
    releaseItemId: releases.itemId,
    version: releases.version,
    name: releases.name,
    ...releasePayloadColumns(ifNoneMatch),
    digest: releases.digest,
    createdAt: releases.createdAt,
  }).from(apikey)
    .leftJoin(organization, eq(organization.id, apikey.referenceId))
    .leftJoin(everyplaceItems, and(eq(everyplaceItems.workspaceId, organization.id), eq(everyplaceItems.kind, "skill"), match))
    .leftJoin(releases, and(eq(releases.itemId, everyplaceItems.id), eq(releases.version, version)))
    .where(usableEpKey(await defaultKeyHasher(raw), eq(apikey.configId, "agent"), Date.now()))
  if (!row) throw unauthorized()
  if (row.remaining !== null) return skillRelease(db, await agentSkill(db, await verifiedToken(keys, authorization), ref), version, ifNoneMatch)
  const metadata = parseMetadata(row.metadata)
  if (!row.orgId || !row.matchedItemId || !metadata.itemIds?.includes(row.matchedItemId)) throw unauthorized()
  if (!row.releaseItemId) throw missing()
  return {
    itemId: row.releaseItemId, version: row.version!, name: row.name!, body: row.body!,
    files: row.files ?? {}, digest: row.digest!, createdAt: row.createdAt!,
  }
}

async function personalToken(db: Db, token: Token) {
  if (token.configId !== "skill") throw unauthorized()
  const itemId = token.metadata.itemId ?? null
  return { ...await profileOwner(db, token, undefined, itemId), itemId }
}

export async function skillToken(db: Db, keys: MachineKeys, authorization: string | null) {
  const raw = bearerToken(authorization, EP_TOKEN)
  if (!raw) throw unauthorized()
  const [row] = await db.select({
    remaining: apikey.remaining,
    workspaceId: everyplaceWorkspaces.id,
    userId: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    itemId: tokenItem,
    hasItem: sql<boolean>`case when ${tokenItem} is null or ${tokenItem} = '' then 1 else exists (select 1 from ${everyplaceItems} where ${everyplaceItems.id} = ${tokenItem} and ${everyplaceItems.workspaceId} = ${everyplaceWorkspaces.id}) end`.mapWith(Boolean),
  }).from(apikey)
    .leftJoin(everyplaceWorkspaces, and(eq(everyplaceWorkspaces.id, tokenWorkspace), eq(everyplaceWorkspaces.userId, apikey.referenceId)))
    .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(usableEpKey(await defaultKeyHasher(raw), eq(apikey.configId, "skill"), Date.now()))
  if (!row) throw unauthorized()
  if (row.remaining !== null) return personalToken(db, await verifiedToken(keys, authorization))
  if (!row.workspaceId || !row.userId || row.email === null || row.emailVerified === null || !row.hasItem) throw unauthorized()
  return { workspaceId: row.workspaceId, userId: row.userId, email: row.email, emailVerified: row.emailVerified, itemId: row.itemId ?? null }
}

export async function authorizedSkillToken(db: Db, keys: MachineKeys, event: H3Event) {
  const token = await skillToken(db, keys, event.req.headers.get("authorization"))
  if (!isMember(token, useServerEnv(event))) throw unauthorized()
  return token
}

export async function readRelease(db: Db, token: Awaited<ReturnType<typeof skillToken>>, itemId: string, version: number, ifNoneMatch?: string | null) {
  if (!itemId || token.itemId !== itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const targetId = sql<string | null>`case when ${everyplaceItems.grantId} is not null then ${skillGrants.itemId} else ${everyplaceItems.id} end`
  const [release] = await db.select({
    itemId: releases.itemId, version: releases.version, name: releases.name, ...releasePayloadColumns(ifNoneMatch),
    digest: releases.digest, createdAt: releases.createdAt,
  }).from(everyplaceItems)
    .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
    .innerJoin(releases, and(eq(releases.itemId, targetId), eq(releases.version, version)))
    .where(and(eq(everyplaceItems.workspaceId, token.workspaceId), eq(everyplaceItems.kind, "skill"), eq(everyplaceItems.id, itemId)))
  if (!release) throw missing()
  return { ...release, files: release.files ?? {}, itemId }
}

export async function releaseForToken(
  db: Db,
  keys: MachineKeys,
  authorization: string | null,
  itemId: string,
  version: number,
  allowMember: (person: { email: string; emailVerified: boolean }) => boolean = () => true,
  ifNoneMatch?: string | null,
) {
  if (!itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const raw = bearerToken(authorization, EP_TOKEN)
  if (!raw) throw unauthorized()
  const targetId = sql<string | null>`case when ${apikey.configId} = 'agent' then ${everyplaceItems.id} when ${everyplaceItems.grantId} is not null then ${skillGrants.itemId} else ${everyplaceItems.id} end`
  const [row] = await db.select({
    configId: apikey.configId,
    remaining: apikey.remaining,
    metadata: apikey.metadata,
    workspaceId: everyplaceWorkspaces.id,
    userId: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    orgId: organization.id,
    matchedItemId: everyplaceItems.id,
    itemKind: everyplaceItems.kind,
    releaseItemId: releases.itemId,
    version: releases.version,
    name: releases.name,
    ...releasePayloadColumns(ifNoneMatch),
    digest: releases.digest,
    createdAt: releases.createdAt,
  }).from(apikey)
    .leftJoin(everyplaceWorkspaces, and(eq(apikey.configId, "skill"), eq(everyplaceWorkspaces.id, tokenWorkspace), eq(everyplaceWorkspaces.userId, apikey.referenceId)))
    .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .leftJoin(organization, and(eq(apikey.configId, "agent"), eq(organization.id, apikey.referenceId)))
    .leftJoin(everyplaceItems, and(
      eq(everyplaceItems.id, itemId),
      eq(everyplaceItems.workspaceId, sql<string | null>`case when ${apikey.configId} = 'agent' then ${organization.id} else ${everyplaceWorkspaces.id} end`),
    ))
    .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
    .leftJoin(releases, and(eq(releases.itemId, targetId), eq(releases.version, version)))
    .where(usableEpKey(await defaultKeyHasher(raw), inArray(apikey.configId, ["skill", "agent"]), Date.now()))
  if (!row) throw unauthorized()
  if (row.remaining !== null) {
    const token = await verifiedToken(keys, authorization)
    if (token.configId === "agent") return skillRelease(db, await agentSkill(db, token, itemId), version, ifNoneMatch)
    const person = await personalToken(db, token)
    if (!allowMember(person)) throw unauthorized()
    return readRelease(db, person, itemId, version, ifNoneMatch)
  }
  const metadata = parseMetadata(row.metadata)
  if (row.configId === "agent") {
    if (!row.orgId || !row.matchedItemId || row.itemKind !== "skill" || !metadata.itemIds?.includes(row.matchedItemId)) throw unauthorized()
    if (!row.releaseItemId) throw missing()
    return {
      itemId: row.releaseItemId, version: row.version!, name: row.name!, body: row.body!,
      files: row.files ?? {}, digest: row.digest!, createdAt: row.createdAt!,
    }
  }
  if (!row.workspaceId || !row.userId || row.email === null || row.emailVerified === null || metadata.itemId !== itemId || !row.matchedItemId)
    throw unauthorized()
  if (!allowMember({ email: row.email, emailVerified: row.emailVerified })) throw unauthorized()
  if (row.itemKind !== "skill" || !row.releaseItemId) throw missing()
  return {
    itemId, version: row.version!, name: row.name!, body: row.body!,
    files: row.files ?? {}, digest: row.digest!, createdAt: row.createdAt!,
  }
}

export async function requestedRelease(db: Db, keys: MachineKeys, event: H3Event, ifNoneMatch?: string | null) {
  const itemId = getRouterParam(event, "itemId") ?? ""
  const version = Number(getRouterParam(event, "version"))
  return releaseForToken(db, keys, event.req.headers.get("authorization"), itemId, version, person => isMember(person, useServerEnv(event)), ifNoneMatch)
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
