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
import type { ReleaseMcpData, ReleaseMcpPlan } from "./skill-catalog.ts"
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

function parseFileMeta(raw: string | null): [string, number][] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const result: [string, number][] = []
  for (const entry of parsed) {
    if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number") {
      result.push([entry[0], entry[1]])
    }
  }
  return result
}

const frontmatterSql = sql<string>`case when ${releases.itemId} is null then '' when instr(substr(${releases.body}, 5), char(10) || '---') > 0 then substr(${releases.body}, 1, 4 + instr(substr(${releases.body}, 5), char(10) || '---') + 5) else substr(${releases.body}, 1, 4096) end`.as("frontmatter")
const bodySizeSql = sql<number>`case when ${releases.itemId} is null then 0 else length(cast(${releases.body} as blob)) end`.mapWith(Number).as("body_size")
const fileMetaSql = sql<string>`case when ${releases.itemId} is null then '[]' else (select json_group_array(json_array(key, length(cast(value as blob)))) from json_each(${releases.files})) end`.as("file_meta")

function readContentSql(skillName: string, path: string) {
  if (path === "SKILL.md") {
    return sql<string | null>`case when ${releases.name} = ${skillName} then ${releases.body} else null end`.as("content")
  }
  return sql<string | null>`case when ${releases.name} = ${skillName} then (select value from json_each(${releases.files}) where key = ${path} and type = 'text' limit 1) else null end`.as("content")
}

async function readSlimReleaseByTarget(
  db: Db,
  targetItemId: string,
  responseItemId: string,
  version: number,
  plan: Exclude<ReleaseMcpPlan, { kind: "full" }>,
): Promise<ReleaseMcpData> {
  const match = and(eq(releases.itemId, targetItemId), eq(releases.version, version))
  if (plan.kind === "meta") {
    const [row] = await db.select({ version: releases.version, name: releases.name }).from(releases).where(match)
    if (!row) throw missing()
    return { kind: "meta", itemId: responseItemId, version: row.version, name: row.name }
  }
  if (plan.kind === "list") {
    const [row] = await db.select({
      version: releases.version, name: releases.name,
      bodySize: bodySizeSql, frontmatter: frontmatterSql, fileMeta: fileMetaSql,
    }).from(releases).where(match)
    if (!row) throw missing()
    return {
      kind: "list", itemId: responseItemId, version: row.version, name: row.name,
      bodySize: row.bodySize, frontmatter: row.frontmatter, fileMeta: parseFileMeta(row.fileMeta),
    }
  }
  const [row] = await db.select({
    version: releases.version, name: releases.name, content: readContentSql(plan.skillName, plan.path),
  }).from(releases).where(match)
  if (!row) throw missing()
  return {
    kind: "read", itemId: responseItemId, version: row.version, name: row.name,
    uri: `skill://${plan.skillName}/${plan.path}`, path: plan.path, content: row.content,
  }
}

async function readSlimPersonalRelease(
  db: Db,
  token: Awaited<ReturnType<typeof skillToken>>,
  itemId: string,
  version: number,
  plan: Exclude<ReleaseMcpPlan, { kind: "full" }>,
): Promise<ReleaseMcpData> {
  if (!itemId || token.itemId !== itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const targetId = sql<string | null>`case when ${everyplaceItems.grantId} is not null then ${skillGrants.itemId} else ${everyplaceItems.id} end`
  const where = and(eq(everyplaceItems.workspaceId, token.workspaceId), eq(everyplaceItems.kind, "skill"), eq(everyplaceItems.id, itemId))
  if (plan.kind === "meta") {
    const [row] = await db.select({ version: releases.version, name: releases.name })
      .from(everyplaceItems)
      .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
      .innerJoin(releases, and(eq(releases.itemId, targetId), eq(releases.version, version)))
      .where(where)
    if (!row) throw missing()
    return { kind: "meta", itemId, version: row.version, name: row.name }
  }
  if (plan.kind === "list") {
    const [row] = await db.select({
      version: releases.version, name: releases.name,
      bodySize: bodySizeSql, frontmatter: frontmatterSql, fileMeta: fileMetaSql,
    }).from(everyplaceItems)
      .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
      .innerJoin(releases, and(eq(releases.itemId, targetId), eq(releases.version, version)))
      .where(where)
    if (!row) throw missing()
    return {
      kind: "list", itemId, version: row.version, name: row.name,
      bodySize: row.bodySize, frontmatter: row.frontmatter, fileMeta: parseFileMeta(row.fileMeta),
    }
  }
  const [row] = await db.select({
    version: releases.version, name: releases.name, content: readContentSql(plan.skillName, plan.path),
  }).from(everyplaceItems)
    .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
    .innerJoin(releases, and(eq(releases.itemId, targetId), eq(releases.version, version)))
    .where(where)
  if (!row) throw missing()
  return {
    kind: "read", itemId, version: row.version, name: row.name,
    uri: `skill://${plan.skillName}/${plan.path}`, path: plan.path, content: row.content,
  }
}

interface ReleaseMcpAuthRow {
  configId: string
  remaining: number | null
  metadata: unknown
  workspaceId: string | null
  userId: string | null
  email: string | null
  emailVerified: boolean | null
  orgId: string | null
  matchedItemId: string | null
  itemKind: string | null
  releaseItemId: string | null
  version: number | null
  name: string | null
}

function authorizeMcpRow(
  row: ReleaseMcpAuthRow,
  itemId: string,
  allowMember: (person: { email: string; emailVerified: boolean }) => boolean,
): { itemId: string; version: number; name: string } {
  const metadata = parseMetadata(row.metadata)
  if (row.configId === "agent") {
    if (!row.orgId || !row.matchedItemId || row.itemKind !== "skill" || !metadata.itemIds?.includes(row.matchedItemId)) throw unauthorized()
    if (!row.releaseItemId || row.version === null || row.name === null) throw missing()
    return { itemId: row.releaseItemId, version: row.version, name: row.name }
  }
  if (!row.workspaceId || !row.userId || row.email === null || row.emailVerified === null || metadata.itemId !== itemId || !row.matchedItemId)
    throw unauthorized()
  if (!allowMember({ email: row.email, emailVerified: row.emailVerified })) throw unauthorized()
  if (row.itemKind !== "skill" || !row.releaseItemId || row.version === null || row.name === null) throw missing()
  return { itemId, version: row.version, name: row.name }
}

/** Loads only the release columns needed by an MCP request while preserving the exact auth and grant checks. */
export async function releaseMcpForToken(
  db: Db,
  keys: MachineKeys,
  authorization: string | null,
  itemId: string,
  version: number,
  plan: ReleaseMcpPlan,
  allowMember: (person: { email: string; emailVerified: boolean }) => boolean = () => true,
): Promise<ReleaseMcpData> {
  if (plan.kind === "full") {
    const release = await releaseForToken(db, keys, authorization, itemId, version, allowMember)
    return { kind: "full", itemId: release.itemId, version: release.version, name: release.name, body: release.body, files: release.files }
  }
  if (!itemId || !Number.isSafeInteger(version) || version < 1) throw unauthorized()
  const raw = bearerToken(authorization, EP_TOKEN)
  if (!raw) throw unauthorized()
  const hashed = await defaultKeyHasher(raw)
  const now = Date.now()
  const targetId = sql<string | null>`case when ${apikey.configId} = 'agent' then ${everyplaceItems.id} when ${everyplaceItems.grantId} is not null then ${skillGrants.itemId} else ${everyplaceItems.id} end`
  const authColumns = {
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
  }
  const wsJoin = and(eq(apikey.configId, "skill"), eq(everyplaceWorkspaces.id, tokenWorkspace), eq(everyplaceWorkspaces.userId, apikey.referenceId))
  const orgJoin = and(eq(apikey.configId, "agent"), eq(organization.id, apikey.referenceId))
  const itemJoin = and(
    eq(everyplaceItems.id, itemId),
    eq(everyplaceItems.workspaceId, sql<string | null>`case when ${apikey.configId} = 'agent' then ${organization.id} else ${everyplaceWorkspaces.id} end`),
  )
  const releaseJoin = and(eq(releases.itemId, targetId), eq(releases.version, version))
  const keyWhere = usableEpKey(hashed, inArray(apikey.configId, ["skill", "agent"]), now)

  const handleRemaining = async () => {
    const token = await verifiedToken(keys, authorization)
    if (token.configId === "agent") {
      const target = await agentSkill(db, token, itemId)
      return readSlimReleaseByTarget(db, target, target, version, plan)
    }
    const person = await personalToken(db, token)
    if (!allowMember(person)) throw unauthorized()
    return readSlimPersonalRelease(db, person, itemId, version, plan)
  }

  if (plan.kind === "meta") {
    const [row] = await db.select(authColumns).from(apikey)
      .leftJoin(everyplaceWorkspaces, wsJoin)
      .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
      .leftJoin(organization, orgJoin)
      .leftJoin(everyplaceItems, itemJoin)
      .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
      .leftJoin(releases, releaseJoin)
      .where(keyWhere)
    if (!row) throw unauthorized()
    if (row.remaining !== null) return handleRemaining()
    return { kind: "meta", ...authorizeMcpRow(row, itemId, allowMember) }
  }
  if (plan.kind === "list") {
    const [row] = await db.select({ ...authColumns, bodySize: bodySizeSql, frontmatter: frontmatterSql, fileMeta: fileMetaSql }).from(apikey)
      .leftJoin(everyplaceWorkspaces, wsJoin)
      .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
      .leftJoin(organization, orgJoin)
      .leftJoin(everyplaceItems, itemJoin)
      .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
      .leftJoin(releases, releaseJoin)
      .where(keyWhere)
    if (!row) throw unauthorized()
    if (row.remaining !== null) return handleRemaining()
    return {
      kind: "list",
      ...authorizeMcpRow(row, itemId, allowMember),
      bodySize: row.bodySize,
      frontmatter: row.frontmatter,
      fileMeta: parseFileMeta(row.fileMeta),
    }
  }
  const [row] = await db.select({ ...authColumns, content: readContentSql(plan.skillName, plan.path) }).from(apikey)
    .leftJoin(everyplaceWorkspaces, wsJoin)
    .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .leftJoin(organization, orgJoin)
    .leftJoin(everyplaceItems, itemJoin)
    .leftJoin(skillGrants, eq(skillGrants.id, everyplaceItems.grantId))
    .leftJoin(releases, releaseJoin)
    .where(keyWhere)
  if (!row) throw unauthorized()
  if (row.remaining !== null) return handleRemaining()
  return {
    kind: "read",
    ...authorizeMcpRow(row, itemId, allowMember),
    uri: `skill://${plan.skillName}/${plan.path}`,
    path: plan.path,
    content: row.content,
  }
}

export async function requestedReleaseMcp(db: Db, keys: MachineKeys, event: H3Event, plan: ReleaseMcpPlan) {
  const itemId = getRouterParam(event, "itemId") ?? ""
  const version = Number(getRouterParam(event, "version"))
  return releaseMcpForToken(db, keys, event.req.headers.get("authorization"), itemId, version, plan, person => isMember(person, useServerEnv(event)))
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
