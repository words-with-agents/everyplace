import { skillActions, type SkillWriter } from "./skill-authorship.ts"
import { agentActor, OWNER, recordHistoryBatch, withHistory, type Actor } from "./history.ts"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { deviceRules } from "../../shared/model-settings.ts"
import { combinedMachineBlobsTag, excludedAgents, TARGETS_TAG_PREFIX, type TargetChoice } from "../../shared/workspace.ts"
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm"
import { alias, type SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"
import type { InferOutput } from "valibot"
import type { AccountEdit, AccountSelection, AgentFiles, BundlePeer, BundleTicket, MachineBody, ModelEdit, MachineTarget, TargetDefault, SyncBody, TailscaleBody, WorkspaceSettings } from "./everyplace-schemas.ts"
import { HTTPError } from "h3"
import { agentIds, skillAgents, type SkillAgent } from "../../shared/agents.ts"
import { readPreference, readPreferenceComputer, readPreferenceName, verifiedReads } from "../../shared/read-preference.ts"
import type { ReadPreferenceSelection } from "../../shared/read-preference.ts"
import { canUseTeleproxy } from "./access.ts"
import { waitingDeliveries, waitingDeliveriesForRow } from "./webhooks.ts"
import { sha256 } from "./tokens.ts"
import { machineWhere, type MachineKeys } from "./machine-keys.ts"
import { apikey, deviceCode as deviceRequests } from "../databases/default/auth.ts"
import { computerJobs, connectionInventory, everyplaceItems, everyplaceMachines, everyplacePairings, everyplaceWorkspaces, skillExclusions } from "../databases/default/everyplace.ts"

// Works on D1 and local SQLite alike: no interactive transactions, so every check-and-write is one
// conditional statement (`WHERE version = ?`, `WHERE used_at IS NULL`).
export type Db = SQLiteAsyncDatabase<"async" | "sync", unknown>

type BatchableDb = Db & { batch?: (queries: readonly unknown[]) => Promise<unknown[]> }

interface BatchHooks {
  target: Db
  before: readonly (() => unknown)[]
  after: readonly (() => unknown)[]
  onBefore?: (results: readonly unknown[]) => void
  onAfter?: (results: readonly unknown[]) => void
}

const pendingBatchHooks = new WeakMap<Db, BatchHooks>()
const selectBatchTargets = new WeakMap<Db, Db>()

/** Runs statements in a single D1 batch round-trip when supported, or sequentially in order on local SQLite. */
export async function batchQueries<const T extends readonly (() => unknown)[]>(
  db: Db,
  queries: T,
): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const unwrapped = selectBatchTargets.get(db)
  if (unwrapped) return batchQueries(unwrapped, queries)
  const hooks = pendingBatchHooks.get(db)
  if (hooks) {
    pendingBatchHooks.delete(db)
    const combined = [...hooks.before, ...queries, ...hooks.after]
    const all = await batchQueries(hooks.target, combined)
    const beforeCount = hooks.before.length
    const bodyEnd = beforeCount + queries.length
    hooks.onBefore?.(all.slice(0, beforeCount))
    hooks.onAfter?.(all.slice(bodyEnd))
    return all.slice(beforeCount, bodyEnd) as { [K in keyof T]: Awaited<ReturnType<T[K]>> }
  }
  const batch = (db as BatchableDb).batch
  if (typeof batch === "function") {
    const built = queries.map(query => query())
    if (!built.length) return [] as { [K in keyof T]: Awaited<ReturnType<T[K]>> }
    return batch.call(db, built) as Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }>
  }
  const results: unknown[] = []
  for (const query of queries) results.push(await query())
  return results as { [K in keyof T]: Awaited<ReturnType<T[K]>> }
}

async function runWithBatchHooks<Result>(
  db: Db,
  before: readonly (() => unknown)[],
  after: readonly (() => unknown)[],
  run: (batchedDb: Db) => Promise<Result>,
): Promise<{ before: readonly unknown[]; after: readonly unknown[]; result: Result }> {
  let beforeResults: readonly unknown[] | undefined
  let afterResults: readonly unknown[] | undefined
  const scoped = new Proxy(db, {})
  pendingBatchHooks.set(scoped, {
    target: db,
    before,
    after,
    onBefore(results) { beforeResults = results },
    onAfter(results) { afterResults = results },
  })
  try {
    const result = await run(scoped)
    if (!beforeResults && before.length) beforeResults = await batchQueries(db, before)
    if (!afterResults && after.length) afterResults = await batchQueries(db, after)
    return { before: beforeResults ?? [], after: afterResults ?? [], result }
  } finally {
    pendingBatchHooks.delete(scoped)
  }
}

function wrapSelectQuery(
  target: object,
  runBatched: (rawQuery: object) => Promise<unknown>,
  isConsumed: () => boolean,
): object {
  const proxy: object = new Proxy(target, {
    get(obj, prop) {
      if (prop === "then" && !isConsumed()) {
        return (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          runBatched(obj).then(onFulfilled, onRejected)
      }
      const value: unknown = Reflect.get(obj, prop, obj)
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        const next: unknown = Reflect.apply(value, obj, args)
        return next === obj ? proxy : next
      }
    },
  })
  return proxy
}

/** Batches the first `db.select(...).from(...)` awaited inside `run` (such as a history merge lookup) with caller preflight reads. */
async function withSelectBatch<Result>(
  db: Db,
  runSelect: (query: () => unknown) => Promise<unknown>,
  run: (batchedDb: Db) => Promise<Result>,
): Promise<Result> {
  let consumed = false
  const runBatched = (rawQuery: object) => {
    consumed = true
    return runSelect(() => rawQuery)
  }
  const batchedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === "select" && !consumed) {
        return (...args: Parameters<Db["select"]>) => {
          const builder = target.select(...args)
          return new Proxy(builder, {
            get(bTarget, bProp) {
              if (bProp === "from" && !consumed) {
                return (...fromArgs: Parameters<typeof bTarget.from>) =>
                  wrapSelectQuery(bTarget.from(...fromArgs), runBatched, () => consumed)
              }
              const value: unknown = Reflect.get(bTarget, bProp, bTarget)
              return typeof value === "function" ? value.bind(bTarget) : value
            },
          })
        }
      }
      const value: unknown = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  selectBatchTargets.set(batchedDb, db)
  try {
    return await run(batchedDb)
  } finally {
    selectBatchTargets.delete(batchedDb)
  }
}

/** Prepends a single read-guard query to the first `batchQueries` call inside `run`. */
export async function withBatchGate<Result>(
  db: Db,
  check: () => PromiseLike<readonly unknown[]>,
  run: (batchedDb: Db) => Promise<Result>,
): Promise<{ allowed: boolean; result: Result }> {
  const { before: [rows], result } = await runWithBatchHooks(db, [check], [], run)
  return { allowed: Array.isArray(rows) && rows.length > 0, result }
}

/** Prepends workspace ownership and optional target machine checks to the first `batchQueries` call inside `run`. */
export async function withBatchTargetCheck<Result>(
  db: Db,
  userId: string,
  workspaceId: string,
  machineId: string | undefined,
  run: (batchedDb: Db) => Promise<Result>,
): Promise<{ owned: boolean; target?: { skillsOnly: boolean }; result: Result }> {
  const before = machineId
    ? [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => db.select({ skillsOnly: everyplaceMachines.skillsOnly }).from(everyplaceMachines)
          .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId))),
      ] as const
    : [() => ownWorkspaceQuery(db, userId, workspaceId)] as const
  const { before: [ownedRows, targetRows], result } = await runWithBatchHooks(db, before, [], run)
  const owned = Array.isArray(ownedRows) && ownedRows.length > 0
  let target: { skillsOnly: boolean } | undefined
  if (Array.isArray(targetRows) && targetRows.length > 0) {
    const first: unknown = targetRows[0]
    if (first && typeof first === "object" && "skillsOnly" in first && typeof first.skillsOnly === "boolean") {
      target = { skillsOnly: first.skillsOnly }
    }
  }
  return { owned, target, result }
}

/** Prepends a workspace ownership and `primaryMachineId` check to the first `batchQueries` call inside `run`. */
export async function withBatchPrimaryCheck<Result>(
  db: Db,
  userId: string,
  workspaceId: string,
  run: (batchedDb: Db) => Promise<Result>,
): Promise<{ owned: boolean; primaryMachineId: string | null; result: Result }> {
  const ownQuery = () => db.select({ primaryMachineId: everyplaceWorkspaces.primaryMachineId })
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  const { before: [rows], result } = await runWithBatchHooks(db, [ownQuery], [], run)
  let owned = false
  let primaryMachineId: string | null = null
  if (Array.isArray(rows) && rows.length > 0) {
    owned = true
    const first: unknown = rows[0]
    if (first && typeof first === "object" && "primaryMachineId" in first && (typeof first.primaryMachineId === "string" || first.primaryMachineId === null)) {
      primaryMachineId = first.primaryMachineId
    }
  }
  return { owned, primaryMachineId, result }
}

async function withBatchAfterRevision<Result>(
  db: Db,
  userId: string,
  workspaceId: string,
  run: (batchedDb: Db) => Promise<Result>,
): Promise<{ revision?: { revision: number }; result: Result }> {
  const revQuery = () => db.select({ revision: everyplaceWorkspaces.revision })
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  const { after: [rows], result } = await runWithBatchHooks(db, [], [revQuery], run)
  let revision: { revision: number } | undefined
  if (Array.isArray(rows) && rows.length > 0) {
    const first: unknown = rows[0]
    if (first && typeof first === "object" && "revision" in first && typeof first.revision === "number") {
      revision = { revision: first.revision }
    }
  }
  return { revision, result }
}

export type FilesMode = "paths"
export type BodyMode = "summary"
export type ItemKind = "skill" | "connection" | "script" | "instruction"
export interface Item {
  id: string
  kind: ItemKind
  files?: Record<string, string>
  filePaths?: string[]
  bodyDeferred?: boolean
  bodyLength?: number
  managed?: boolean
  shared?: boolean
  targetDefaults?: Partial<Record<SkillAgent, boolean>>
  optIn?: boolean
  name: string
  body: string
  source: string
  version: number
  updatedAt: number
}
export interface Machine {
  id: string
  name: string
  icon: typeof everyplaceMachines.$inferSelect.icon
  lastSeen: number
  revision: number
  skillsOnly: boolean
  skillFiles: boolean
  skillTargets: boolean
  connectionTargets: boolean
  overrides: Pick<typeof skillExclusions.$inferSelect, "itemId" | "agent">[]
  exclusions: Pick<typeof skillExclusions.$inferSelect, "itemId" | "agent">[]
  conflict: boolean
  diskFree: number | null
  memoryFree: number | null
  load: typeof everyplaceMachines.$inferSelect.load
  setup: typeof everyplaceMachines.$inferSelect.setup
  cua?: typeof everyplaceMachines.$inferSelect.cua
  accountSelection: typeof everyplaceMachines.$inferSelect.accountSelection
  doctor: typeof everyplaceMachines.$inferSelect.doctor
  jobs: string[]
  sharesJobs: boolean
  modelReport: typeof everyplaceMachines.$inferSelect.modelReport
  agentFiles: AgentFiles | null
  tailscale: { checkedAt: number | null; peers: InferOutput<typeof TailscaleBody>["peers"] } | null
}
export type MachineBlobField = "icon" | "doctor" | "modelReport" | "agentFiles"
/** A computer in a poll. Its targets and static blobs are left out when the caller already holds them. */
export type MachineUpdate = Omit<Machine, "exclusions" | "overrides" | MachineBlobField>
  & Partial<Pick<Machine, "exclusions" | "overrides" | MachineBlobField>>
export type WorkspaceUpdate = Pick<typeof everyplaceWorkspaces.$inferSelect,
  "id" | "name" | "importProfile" | "revision" | "agentAccess" | "agentUsageAccess" | "shareSessions" | "primaryMachineId" | "modelRules"
> & {
  items: Item[] | null
  machines: Machine[]
}

export interface ItemInput {
  id?: string
  kind: ItemKind
  name: string
  body: string
  source?: string
  profile?: string
  version?: number
  machineId?: string
}
export type DeviceReport = InferOutput<typeof SyncBody>

export const PAIRING_TTL_MS = 10 * 60 * 1000

const notFound = () => new HTTPError({ status: 404, message: "No profile with that id." })

export function newId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return prefix + Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 20)
}

/** Parses `If-None-Match` into wildcard (`*`) or candidate unquoted ETag values (ignoring `W/` weakness). */
export function parseIfNoneMatch(header: string | null | undefined): { wildcard: boolean; digests: string[] } {
  const trimmed = header?.trim()
  if (!trimmed) return { wildcard: false, digests: [] }
  if (trimmed === "*") return { wildcard: true, digests: [] }
  const digests = new Set<string>()
  for (const part of trimmed.split(",")) {
    const tag = part.trim()
    const unweak = tag.startsWith("W/") ? tag.slice(2) : tag
    if (unweak.length >= 2 && unweak.startsWith("\"") && unweak.endsWith("\"")) {
      digests.add(unweak.slice(1, -1))
    }
  }
  return { wildcard: false, digests: [...digests] }
}

/** RFC 9110 weak ETag comparison for conditional GET/HEAD (`If-None-Match`). */
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false
  const trimmed = ifNoneMatch.trim()
  if (trimmed === "*") return true
  const target = etag.startsWith("W/") ? etag.slice(2) : etag
  for (const part of trimmed.split(",")) {
    const tag = part.trim()
    if ((tag.startsWith("W/") ? tag.slice(2) : tag) === target) return true
  }
  return false
}

/** Upper-cases and drops dashes and spaces, so `abcd-efgh` and `ABCDEFGH` claim the same code. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "")
}

export const nameInUse = ({ kind, name }: Pick<Item, "kind" | "name">) => `This profile already has ${kind === "instruction" ? "an" : "a"} ${kind} named ${name}.`

export const isUniqueViolation = (error: unknown) => /UNIQUE constraint failed/i.test(String(error instanceof Error ? error.cause ?? error : error))

const warmLogoTag = sql<boolean>`${everyplaceWorkspaces.logoTag} IS NOT NULL AND substr(${everyplaceWorkspaces.logoTag}, 1, 1) <> '!'`

function isWarmLogoTag(tag: string | null | undefined): tag is string {
  return tag !== null && tag !== undefined && !tag.startsWith("!")
}

export function listWorkspaces(db: Db, userId: string, includeLogos = false) {
  return db
    .select({ id: everyplaceWorkspaces.id, name: everyplaceWorkspaces.name, ...(includeLogos && {
      logo: everyplaceWorkspaces.logo,
      personal: sql<boolean>`${everyplaceWorkspaces.importProfile} = 'Personal'`.mapWith(Boolean),
    }) })
    .from(everyplaceWorkspaces)
    .where(eq(everyplaceWorkspaces.userId, userId))
    .orderBy(asc(everyplaceWorkspaces.createdAt), asc(everyplaceWorkspaces.name))
}

/** Lists workspaces for the web index, skipping logo PNG bytes in SQL when `logo_tag` is warm. */
export function listWorkspacesWithLogoTags(db: Db, userId: string) {
  return db
    .select({
      id: everyplaceWorkspaces.id,
      name: everyplaceWorkspaces.name,
      logo: sql<string | null>`CASE WHEN ${warmLogoTag} THEN NULL ELSE (SELECT w2.logo FROM ${everyplaceWorkspaces} AS w2 WHERE w2.id = "workspaces"."id") END`.as("logo"),
      logoTag: everyplaceWorkspaces.logoTag,
      personal: sql<boolean>`${everyplaceWorkspaces.importProfile} = 'Personal'`.mapWith(Boolean),
    })
    .from(everyplaceWorkspaces)
    .where(eq(everyplaceWorkspaces.userId, userId))
    .orderBy(asc(everyplaceWorkspaces.createdAt), asc(everyplaceWorkspaces.name))
}

async function backfillWorkspaceLogoTags(db: Db, dirty: readonly DirtyBlobTag[]) {
  if (!dirty.length) return
  await batchQueries(db, dirty.map(({ id, previous, next }) => () =>
    db.update(everyplaceWorkspaces)
      .set({ logoTag: next })
      .where(and(
        eq(everyplaceWorkspaces.id, id),
        previous === null ? isNull(everyplaceWorkspaces.logoTag) : eq(everyplaceWorkspaces.logoTag, previous),
      )),
  ))
}

/** Replaces stored raster logos with versioned binary URLs, backfilling `logo_tag` lazily for legacy rows. */
export async function resolveWorkspaceLogoUrls<T extends { id: string; logo?: string | null; logoTag?: string | null }>(
  db: Db,
  workspaces: readonly T[],
): Promise<Array<Omit<T, "logoTag"> & { logo: string | null }>> {
  const dirty: DirtyBlobTag[] = []
  const resolved = workspaces.map(({ logoTag = null, ...ws }) => {
    if (isWarmLogoTag(logoTag)) {
      return { ...ws, logo: workspaceLogoUrl(ws.id, logoTag) }
    }
    if (!ws.logo) return { ...ws, logo: null }
    const parsed = parseDataUrlImage(ws.logo)
    if (!parsed) return { ...ws, logo: ws.logo }
    dirty.push({ id: ws.id, previous: logoTag, next: parsed.digest })
    return { ...ws, logo: workspaceLogoUrl(ws.id, parsed.digest) }
  })
  await backfillWorkspaceLogoTags(db, dirty)
  return resolved
}

export async function initializeWorkspaces(db: Db, userId: string) {
  const found = await listWorkspaces(db, userId, true)
  if (found.length) return found
  await db.run(sql`INSERT INTO ${everyplaceWorkspaces} (id, user_id, name, import_profile, created_at)
    VALUES (${newId("ws_")}, ${userId}, 'Personal', 'Personal', ${Date.now()})
    ON CONFLICT (user_id, import_profile) DO NOTHING`)
  return listWorkspaces(db, userId, true)
}

export async function createWorkspace(db: Db, userId: string, name: string) {
  const id = newId("ws_")
  const createdAt = Date.now()
  const shareSessions = sql`coalesce((select min(share_sessions) from ${everyplaceWorkspaces} where user_id = ${userId}), 1)`
  try {
    const [created] = await db.all<{ id: string }>(sql`
      INSERT INTO ${everyplaceWorkspaces} (id, user_id, name, import_profile, share_sessions, created_at)
      VALUES (${id}, ${userId}, ${name}, ${name}, ${shareSessions}, ${createdAt})
      ON CONFLICT (user_id, import_profile) DO NOTHING
      RETURNING id
    `)
    if (!created) {
      await db.run(sql`
        INSERT INTO ${everyplaceWorkspaces} (id, user_id, name, import_profile, share_sessions, created_at)
        VALUES (${id}, ${userId}, ${name}, ${id}, ${shareSessions}, ${createdAt})
      `)
    }
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "You already have a profile with that name." })
    throw error
  }
  return { id, name }
}

export async function updateWorkspace(
  db: Db,
  userId: string,
  workspaceId: string,
  settings: Partial<Pick<InferOutput<typeof WorkspaceSettings>, "logo">> & { name?: string },
  by: Actor = OWNER,
) {
  const changes: Partial<Pick<typeof everyplaceWorkspaces.$inferInsert, "name" | "logo" | "logoTag">> = {
    ...(settings.name !== undefined && { name: settings.name }),
    ...(settings.logo !== undefined && {
      logo: settings.logo,
      logoTag: settings.logo === null ? null : (parseDataUrlImage(settings.logo)?.digest ?? null),
    }),
  }
  const historyFields = [
    ...(settings.name !== undefined ? ["name"] : []),
    ...(settings.logo !== undefined ? ["logo"] : []),
  ]
  try {
    const [updated] = await withHistory(db, () => db.update(everyplaceWorkspaces)
      .set(changes)
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
      .returning({ id: everyplaceWorkspaces.id }),
    { workspaceId, type: "workspace.updated", data: { fields: historyFields }, subject: `workspace:${workspaceId}`, label: changes.name }, by)
    if (!updated) throw notFound()
    return updated
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "You already have a profile with that name." })
    throw error
  }
}

const workspaceColumns = {
  id: everyplaceWorkspaces.id,
  userId: everyplaceWorkspaces.userId,
  primaryMachineId: everyplaceWorkspaces.primaryMachineId,
  name: everyplaceWorkspaces.name,
  importProfile: everyplaceWorkspaces.importProfile,
  revision: everyplaceWorkspaces.revision,
  agentAccess: everyplaceWorkspaces.agentAccess,
  agentUsageAccess: everyplaceWorkspaces.agentUsageAccess,
  shareSessions: everyplaceWorkspaces.shareSessions,
  createdAt: everyplaceWorkspaces.createdAt,
}

/** Every read and write goes through this, so another user's workspace id is a 404, never a 403. */
export function ownWorkspaceQuery(db: Db, userId: string, workspaceId: string) {
  return db.select({ id: everyplaceWorkspaces.id })
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
}

export async function ownWorkspace(db: Db, userId: string, workspaceId: string) {
  const [row] = await db
    .select(workspaceColumns)
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw notFound()
  return row
}

async function ownWorkspaceWithRules(db: Db, userId: string, workspaceId: string) {
  const [row] = await db
    .select({ ...workspaceColumns, modelRules: everyplaceWorkspaces.modelRules })
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw notFound()
  return row
}

const syncItemColumns = {
  id: everyplaceItems.id,
  kind: everyplaceItems.kind,
  name: everyplaceItems.name,
  body: everyplaceItems.body,
  files: everyplaceItems.files,
  grantId: everyplaceItems.grantId,
  targetDefaults: everyplaceItems.targetDefaults,
  optIn: everyplaceItems.optIn,
  readPreference: everyplaceItems.readPreference,
  source: everyplaceItems.source,
  version: everyplaceItems.version,
  updatedAt: everyplaceItems.updatedAt,
}

function itemRows(db: Db, workspaceId: string | SQLWrapper, skillsOnly = false) {
  return db.select(syncItemColumns)
    .from(everyplaceItems)
    .where(and(eq(everyplaceItems.workspaceId, workspaceId), skillsOnly ? eq(everyplaceItems.kind, "skill") : undefined))
    .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
}

/** Only items written after `held`, seeking `items_workspace_revision_idx` instead of scanning unchanged bodies. */
function itemRowsSince(db: Db, workspaceId: string, skillsOnly: boolean, held: number) {
  return db.select(syncItemColumns)
    .from(everyplaceItems)
    .where(and(
      eq(everyplaceItems.workspaceId, workspaceId),
      gt(everyplaceItems.revision, held),
      skillsOnly ? eq(everyplaceItems.kind, "skill") : undefined,
    ))
}

/** Item target metadata from covering index `items_workspace_targets_idx` without reading body/files overflow pages. */
function itemTargetRows(db: Db, workspaceId: string, skillsOnly = false) {
  return db.select({
    id: everyplaceItems.id,
    kind: everyplaceItems.kind,
    name: everyplaceItems.name,
    optIn: everyplaceItems.optIn,
    targetDefaults: everyplaceItems.targetDefaults,
  }).from(everyplaceItems)
    .where(and(eq(everyplaceItems.workspaceId, workspaceId), skillsOnly ? eq(everyplaceItems.kind, "skill") : undefined))
    .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
}

function itemReadPreferenceRow(db: Db, workspaceId: string) {
  return db.select(syncItemColumns)
    .from(everyplaceItems)
    .where(and(
      eq(everyplaceItems.workspaceId, workspaceId),
      eq(everyplaceItems.kind, "instruction"),
      eq(everyplaceItems.name, readPreferenceName),
    ))
}

function connectionRowsForPreference(db: Db, workspaceId: string) {
  return db.select({
    id: everyplaceItems.id,
    kind: everyplaceItems.kind,
    name: everyplaceItems.name,
    version: everyplaceItems.version,
    body: everyplaceItems.body,
  }).from(everyplaceItems)
    .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceItems.kind, "connection")))
}

const targetColumns = { itemId: skillExclusions.itemId, agent: skillExclusions.agent, enabled: skillExclusions.enabled, automatic: skillExclusions.automatic }
type Target = Pick<typeof skillExclusions.$inferSelect, keyof typeof targetColumns>

export async function setTargetDefault(db: Db, userId: string, workspaceId: string, input: InferOutput<typeof TargetDefault>, by: Actor = OWNER) {
  const { itemIds, agent, enabled } = input
  const match = and(eq(everyplaceItems.workspaceId, workspaceId), sql`${everyplaceItems.id} IN (SELECT value FROM json_each(${JSON.stringify(itemIds)}))`,
    inArray(everyplaceItems.kind, ["skill", "connection"]))
  const { revision, result: changed } = await withBatchAfterRevision(db, userId, workspaceId, d =>
    withHistory(d, () => db.update(everyplaceItems).set({
      targetDefaults: sql`json_set(coalesce(target_defaults, '{}'), ${"$." + agent}, json(${JSON.stringify(enabled)}))`,
    }).where(and(
      exists(ownWorkspaceQuery(db, userId, workspaceId)),
      match,
      sql`(SELECT count(*) FROM ${everyplaceItems} WHERE ${match}) = ${itemIds.length}`,
    )).returning({ id: everyplaceItems.id }),
    { workspaceId, type: "item.targets.changed", data: { agent, enabled }, ...itemIds.length === 1 ? { subject: `item:${itemIds[0]}` } : { label: `${itemIds.length} items` } }, by),
  )
  if (!changed.length || !revision) throw notFound()
  return revision
}

export async function setSkillTarget(db: Db, userId: string, workspaceId: string, machineId: string, target: InferOutput<typeof MachineTarget>, by: Actor = OWNER, requiredKind?: "skill") {
  const { itemId, agent, enabled } = target
  // Skills and connections reach only the agents with a skills folder; instructions reach them all.
  const kinds = skillAgents.some(a => a.id === agent) ? ["skill", "connection", "instruction"] as const : ["instruction"] as const
  const [owned, matched] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({
      machine: everyplaceMachines.name.as("machine_name"),
      name: everyplaceItems.name,
      kind: everyplaceItems.kind,
      skillsOnly: everyplaceMachines.skillsOnly,
      skillTargets: everyplaceMachines.skillTargets,
      connectionTargets: everyplaceMachines.connectionTargets,
      hasAgentFiles: sql<boolean>`${everyplaceMachines.agentFiles} IS NOT NULL`.mapWith(Boolean),
      skillFiles: everyplaceMachines.skillFiles,
      hasFiles: sql<boolean>`json_type(${everyplaceItems.files}) = 'object' AND EXISTS (SELECT 1 FROM json_each(${everyplaceItems.files}))`.mapWith(Boolean),
    }).from(everyplaceMachines)
      .innerJoin(everyplaceItems, eq(everyplaceItems.workspaceId, everyplaceMachines.workspaceId))
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, machineId),
        inArray(everyplaceItems.kind, kinds), requiredKind && eq(everyplaceItems.kind, requiredKind), eq(everyplaceItems.id, itemId))),
  ] as const)
  if (!owned[0]) throw notFound()
  const machine = matched[0]
  if (!machine) throw new HTTPError({ status: 404, message: "No matching item and computer for this agent." })
  if (machine.skillsOnly && machine.kind !== "skill") throw new HTTPError({ status: 409, message: "This computer syncs skills only." })
  // A computer that reports its agents' files honours instructions turned off for an agent.
  const supported = machine.kind === "skill" ? machine.skillTargets : machine.kind === "connection" ? machine.connectionTargets : machine.hasAgentFiles
  if (!supported || (enabled && !machine.skillFiles && machine.hasFiles)) throw new HTTPError({ status: 409, message: "Update the CLI on this computer first." })
  if (enabled === null && machine.kind === "instruction") throw new HTTPError({ status: 400, message: "Choose an instruction setting." })
  const event = { workspaceId, type: "item.targets.changed", data: { agent, enabled, machine: machine.machine }, subject: `item:${itemId}`, label: machine.name, machineId } as const
  const clear = enabled === null || (machine.kind === "instruction" && enabled)
  const { revision } = await withBatchAfterRevision(db, userId, workspaceId, d =>
    withHistory(d, () => clear
      ? db.delete(skillExclusions).where(and(eq(skillExclusions.machineId, machineId),
          eq(skillExclusions.itemId, itemId), eq(skillExclusions.agent, agent)))
      : db.insert(skillExclusions).values({ machineId, itemId, agent, enabled }).onConflictDoUpdate({
          target: [skillExclusions.machineId, skillExclusions.itemId, skillExclusions.agent],
          set: { automatic: false, enabled },
        }), event, by),
  )
  if (!revision) throw notFound()
  return revision
}

const workspaceMachineLiveColumns = {
  id: everyplaceMachines.id,
  name: everyplaceMachines.name,
  lastSeen: everyplaceMachines.lastSeen,
  revision: everyplaceMachines.revision,
  skillsOnly: everyplaceMachines.skillsOnly,
  skillFiles: everyplaceMachines.skillFiles,
  skillTargets: everyplaceMachines.skillTargets,
  connectionTargets: everyplaceMachines.connectionTargets,
  conflict: everyplaceMachines.conflict,
  diskFree: everyplaceMachines.diskFree,
  memoryFree: everyplaceMachines.memoryFree,
  load: everyplaceMachines.load,
  setup: everyplaceMachines.setup,
  cua: everyplaceMachines.cua,
  accountSelection: everyplaceMachines.accountSelection,
  jobs: everyplaceMachines.jobs,
  discoveryId: everyplaceMachines.discoveryId,
  tailscale: everyplaceMachines.tailscale,
}

const workspaceMachineColumns = {
  ...workspaceMachineLiveColumns,
  icon: everyplaceMachines.icon,
  doctor: everyplaceMachines.doctor,
  modelReport: everyplaceMachines.modelReport,
  agentFiles: everyplaceMachines.agentFiles,
}

const warmBlobTag = sql<boolean>`${everyplaceMachines.blobTag} IS NOT NULL AND substr(${everyplaceMachines.blobTag}, 1, 1) <> '!'`

function isWarmBlobTag(tag: string | null): tag is string {
  return tag !== null && !tag.startsWith("!")
}

export function machineIconUrl(workspaceId: string, machineId: string, tag: string): `/api/workspaces/${string}/machines/${string}/icon${string}` {
  return `/api/workspaces/${workspaceId}/machines/${machineId}/icon?v=${tag}`
}

function machineDisplayIcon(workspaceId: string, machineId: string, icon: Machine["icon"], tag: string): Machine["icon"] {
  if (icon === null) return null
  if (icon.startsWith("data:")) return machineIconUrl(workspaceId, machineId, tag)
  return icon
}

const ALLOWED_ICON_DATA_URL = /^data:(image\/(?:png|webp|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/

function parseDataUrlImage(value: string | null | undefined): { mime: string; bytes: Uint8Array<ArrayBuffer>; digest: string } | null {
  const match = value ? ALLOWED_ICON_DATA_URL.exec(value) : null
  if (!match) return null
  const mime = match[1]!
  const bytes = new Uint8Array(Buffer.from(match[2]!, "base64"))
  const digest = createHash("sha256").update(bytes).digest("base64url").slice(0, 12)
  return { mime, bytes, digest }
}

export function workspaceLogoUrl(workspaceId: string, tag: string): `/api/workspaces/${string}/logo?v=${string}` {
  return `/api/workspaces/${workspaceId}/logo?v=${tag}`
}

export function workspaceDisplayLogo(workspaceId: string, logo: string | null): string | null {
  if (!logo) return null
  const parsed = parseDataUrlImage(logo)
  return parsed ? workspaceLogoUrl(workspaceId, parsed.digest) : logo
}

export async function getWorkspaceLogoResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  options?: { version?: string | null; ifNoneMatch?: string | null },
): Promise<Response> {
  const inm = parseIfNoneMatch(options?.ifNoneMatch)
  const matched = inm.wildcard
    ? warmLogoTag
    : inm.digests.length === 1
      ? sql<boolean>`(${warmLogoTag}) AND ${everyplaceWorkspaces.logoTag} = ${inm.digests[0]!}`
      : inm.digests.length > 1
        ? sql<boolean>`(${warmLogoTag}) AND ${inArray(everyplaceWorkspaces.logoTag, inm.digests)}`
        : sql<boolean>`0`
  const [row] = await db.select({
    logoTag: everyplaceWorkspaces.logoTag,
    matched: sql<boolean>`CASE WHEN ${matched} THEN 1 ELSE 0 END`.mapWith(Boolean).as("matched"),
    logo: sql<string | null>`CASE WHEN ${matched} THEN NULL ELSE ${everyplaceWorkspaces.logo} END`.as("logo"),
  }).from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw new HTTPError({ status: 404, message: "No custom logo for this profile." })
  const version = options?.version ?? null
  if (row.matched && isWarmLogoTag(row.logoTag)) {
    const etag = `"${row.logoTag}"`
    const cacheControl = version === row.logoTag ? "private, max-age=31536000, immutable" : "private, no-cache"
    return new Response(null, {
      status: 304,
      headers: { etag, "cache-control": cacheControl, "x-content-type-options": "nosniff" },
    })
  }
  const parsed = parseDataUrlImage(row.logo)
  if (!parsed) throw new HTTPError({ status: 404, message: "No custom logo for this profile." })
  if (!isWarmLogoTag(row.logoTag)) {
    await backfillWorkspaceLogoTags(db, [{ id: workspaceId, previous: row.logoTag, next: parsed.digest }])
  }
  const etag = `"${parsed.digest}"`
  const cacheControl = version === parsed.digest ? "private, max-age=31536000, immutable" : "private, no-cache"
  if (etagMatches(options?.ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: { etag, "cache-control": cacheControl, "x-content-type-options": "nosniff" },
    })
  }
  return new Response(parsed.bytes, {
    status: 200,
    headers: {
      "content-type": parsed.mime,
      "x-content-type-options": "nosniff",
      "cache-control": cacheControl,
      etag,
    },
  })
}

export async function getMachineIconResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  machineId: string,
  options?: { version?: string | null; ifNoneMatch?: string | null },
): Promise<Response> {
  const [row] = await db.select({
    icon: everyplaceMachines.icon,
    blobTag: everyplaceMachines.blobTag,
  }).from(everyplaceMachines)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
    .where(and(
      eq(everyplaceWorkspaces.id, workspaceId),
      eq(everyplaceWorkspaces.userId, userId),
      eq(everyplaceMachines.id, machineId),
    ))
  const parsed = parseDataUrlImage(row?.icon)
  if (!parsed) throw new HTTPError({ status: 404, message: "No custom icon for this computer." })
  const etag = `"${parsed.digest}"`
  const version = options?.version ?? null
  const immutable = Boolean(version && (version === parsed.digest || (isWarmBlobTag(row!.blobTag) && version === row!.blobTag)))
  const cacheControl = immutable ? "private, max-age=31536000, immutable" : "private, no-cache"
  if (etagMatches(options?.ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: { etag, "cache-control": cacheControl, "x-content-type-options": "nosniff" },
    })
  }
  return new Response(parsed.bytes, {
    status: 200,
    headers: {
      "content-type": parsed.mime,
      "x-content-type-options": "nosniff",
      "cache-control": cacheControl,
      etag,
    },
  })
}

function machineLiveFields(m: Pick<typeof everyplaceMachines.$inferSelect, keyof typeof workspaceMachineLiveColumns>, jobsAt: number | null, jobsCutoff: number) {
  return {
    id: m.id,
    name: m.name,
    lastSeen: m.lastSeen,
    revision: m.revision,
    skillsOnly: m.skillsOnly,
    skillFiles: m.skillFiles,
    skillTargets: m.skillTargets,
    connectionTargets: m.connectionTargets,
    conflict: m.conflict,
    diskFree: m.diskFree,
    memoryFree: m.memoryFree,
    load: m.load,
    setup: m.setup,
    cua: m.cua,
    accountSelection: m.accountSelection,
    jobs: JSON.parse(m.jobs) as string[],
    sharesJobs: jobsAt !== null && jobsAt > jobsCutoff,
    tailscale: m.discoveryId ? m.tailscale ?? { checkedAt: null, peers: null } : null,
  }
}

function workspaceHeader(workspace: Awaited<ReturnType<typeof ownWorkspaceWithRules>>, machineIds: Set<string>) {
  return {
    id: workspace.id,
    name: workspace.name,
    importProfile: workspace.importProfile,
    revision: workspace.revision,
    agentAccess: workspace.agentAccess,
    agentUsageAccess: workspace.agentUsageAccess,
    shareSessions: workspace.shareSessions,
    primaryMachineId: workspace.primaryMachineId,
    modelRules: workspace.modelRules?.filter(rule => !rule.machineId || machineIds.has(rule.machineId)) ?? null,
  }
}

function buildWorkspaceUpdate<T>(
  workspace: Awaited<ReturnType<typeof ownWorkspaceWithRules>>,
  rows: Pick<typeof everyplaceItems.$inferSelect, "id" | "kind" | "optIn" | "targetDefaults">[],
  items: T,
  machines: { machine: Pick<typeof everyplaceMachines.$inferSelect, keyof typeof workspaceMachineColumns>; jobsAt: number | null }[],
  exclusions: (Target & { machineId: string })[],
) {
  const exclusionsByMachine = Map.groupBy(exclusions, e => e.machineId)
  const machineIds = new Set(machines.map(m => m.machine.id))
  const jobsCutoff = Date.now() - 7 * 86_400_000
  return {
    ...workspaceHeader(workspace, machineIds),
    items,
    machines: machines.map(({ machine: m, jobsAt }): Machine => {
      const choices = exclusionsByMachine.get(m.id) ?? []
      const byItem = Map.groupBy(choices, e => e.itemId)
      return {
        ...machineLiveFields(m, jobsAt, jobsCutoff),
        icon: m.icon,
        exclusions: rows.flatMap(row => excludedAgents(row, byItem).map(agent => ({ itemId: row.id, agent }))),
        overrides: choices.filter(e => !e.automatic).map(({ itemId, agent }) => ({ itemId, agent })),
        doctor: m.doctor,
        modelReport: m.modelReport,
        agentFiles: m.agentFiles,
      }
    }),
  }
}

function workspaceMachines(db: Db, workspaceId: string) {
  return db.select({ machine: workspaceMachineColumns, jobsAt: computerJobs.reportedAt }).from(everyplaceMachines)
    .leftJoin(computerJobs, eq(computerJobs.machineId, everyplaceMachines.id))
    .where(eq(everyplaceMachines.workspaceId, workspaceId)).orderBy(asc(everyplaceMachines.createdAt))
}

function workspaceMachinesRaw(db: Db, workspaceId: string | SQLWrapper, heldBlobsJson?: string | null) {
  if (heldBlobsJson) {
    const matched = sql<boolean>`(${warmBlobTag}) AND ${everyplaceMachines.blobTag} = json_extract(${heldBlobsJson}, '$."' || replace(${everyplaceMachines.id}, '"', '') || '"')`
    return db.select({
      machine: {
        ...workspaceMachineLiveColumns,
        blobTag: everyplaceMachines.blobTag,
        blobsMatched: sql<boolean>`CASE WHEN ${matched} THEN 1 ELSE 0 END`.mapWith(Boolean).as("blobs_matched"),
        icon: sql<typeof everyplaceMachines.$inferSelect.icon>`CASE WHEN ${matched} THEN NULL WHEN substr(${everyplaceMachines.icon}, 1, 5) = 'data:' AND ${warmBlobTag} THEN 'data:' ELSE ${everyplaceMachines.icon} END`.as("icon_raw"),
        doctor: sql<string | null>`CASE WHEN ${matched} THEN NULL ELSE ${everyplaceMachines.doctor} END`.as("doctor_raw"),
        modelReport: sql<string | null>`CASE WHEN ${matched} THEN NULL ELSE ${everyplaceMachines.modelReport} END`.as("model_report_raw"),
        agentFiles: sql<string | null>`CASE WHEN ${matched} THEN NULL ELSE ${everyplaceMachines.agentFiles} END`.as("agent_files_raw"),
      },
      jobsAt: computerJobs.reportedAt,
    }).from(everyplaceMachines)
      .leftJoin(computerJobs, eq(computerJobs.machineId, everyplaceMachines.id))
      .where(eq(everyplaceMachines.workspaceId, workspaceId)).orderBy(asc(everyplaceMachines.createdAt))
  }
  return db.select({
    machine: {
      ...workspaceMachineLiveColumns,
      blobTag: everyplaceMachines.blobTag,
      blobsMatched: sql<boolean>`0`.mapWith(Boolean).as("blobs_matched"),
      icon: sql<typeof everyplaceMachines.$inferSelect.icon>`CASE WHEN substr(${everyplaceMachines.icon}, 1, 5) = 'data:' AND ${warmBlobTag} THEN 'data:' ELSE ${everyplaceMachines.icon} END`.as("icon_raw"),
      doctor: sql<string | null>`${everyplaceMachines.doctor}`.as("doctor_raw"),
      modelReport: sql<string | null>`${everyplaceMachines.modelReport}`.as("model_report_raw"),
      agentFiles: sql<string | null>`${everyplaceMachines.agentFiles}`.as("agent_files_raw"),
    },
    jobsAt: computerJobs.reportedAt,
  }).from(everyplaceMachines)
    .leftJoin(computerJobs, eq(computerJobs.machineId, everyplaceMachines.id))
    .where(eq(everyplaceMachines.workspaceId, workspaceId)).orderBy(asc(everyplaceMachines.createdAt))
}

type RawWorkspaceMachine = Awaited<ReturnType<typeof workspaceMachinesRaw>>[number]["machine"]

function machineBlobTag(m: Pick<RawWorkspaceMachine, "icon" | "doctor" | "modelReport" | "agentFiles">): string {
  const hash = createHash("sha256")
  const fields = [m.icon, m.doctor, m.modelReport, m.agentFiles]
  for (const value of fields) {
    if (value === null) {
      hash.update("\0")
    } else {
      hash.update(String(value.length))
      hash.update(":")
      hash.update(value)
      hash.update("\0")
    }
  }
  return hash.digest("base64url").slice(0, 12)
}

function parseHeldTags(encoded?: string | null): { all: string | null; byId: Map<string, string> } | null {
  if (!encoded) return null
  if (encoded.startsWith("*:")) {
    const tag = encoded.slice(2)
    return tag ? { all: tag, byId: new Map() } : null
  }
  const byId = new Map<string, string>()
  for (const entry of encoded.split(",")) {
    const sep = entry.indexOf(":")
    if (sep <= 0 || sep === entry.length - 1) continue
    byId.set(entry.slice(0, sep), entry.slice(sep + 1))
  }
  return byId.size ? { all: null, byId } : null
}

function parseHeldTargets(encoded?: string | null): { all: string | null; byId: Map<string, string> } | null {
  if (!encoded?.startsWith(TARGETS_TAG_PREFIX)) return null
  return parseHeldTags(encoded.slice(TARGETS_TAG_PREFIX.length))
}

function sortedChoices(choices: Target[]): Target[] {
  for (let i = 1; i < choices.length; i++) {
    const prev = choices[i - 1]!
    const cur = choices[i]!
    if (prev.itemId > cur.itemId || (prev.itemId === cur.itemId && prev.agent > cur.agent)) {
      return [...choices].sort((a, b) => a.itemId === b.itemId
        ? Number(a.agent > b.agent) - Number(a.agent < b.agent)
        : Number(a.itemId > b.itemId) - Number(a.itemId < b.itemId))
    }
  }
  return choices
}

const EMPTY_TARGETS_TAG = createHash("sha256").update("v2").digest("base64url").slice(0, 12)

/** Digests only one machine's own `skill_exclusions` rows so item edits never invalidate untouched computers. */
function machineTargetsTag(choices: TargetChoice[]): string {
  if (!choices.length) return EMPTY_TARGETS_TAG
  const hash = createHash("sha256")
  hash.update("v2")
  const ordered = sortedChoices(choices)
  let chunk = ""
  for (let i = 0; i < ordered.length; i++) {
    const e = ordered[i]!
    chunk += `\n${e.itemId}\0${e.agent}\0${e.enabled ? "1" : "0"}${e.automatic ? "1" : "0"}`
  }
  hash.update(chunk)
  return hash.digest("base64url").slice(0, 12)
}

function parseJson<T>(raw: string | null): T | null {
  return raw === null ? null : JSON.parse(raw) as T
}

function workspaceExclusions(db: Db, workspaceId: string | SQLWrapper, have?: string | null) {
  const haveRevision = parseSinceRevision(have)
  return db.select({ ...targetColumns, machineId: skillExclusions.machineId }).from(skillExclusions)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, skillExclusions.machineId))
    .where(and(eq(everyplaceMachines.workspaceId, workspaceId), haveRevision === null || typeof workspaceId !== "string" ? undefined : revisionMoved(workspaceId, haveRevision)))
}

const revisionMoved = (workspaceId: string, revision: number) =>
  sql`(SELECT ${everyplaceWorkspaces.revision} FROM ${everyplaceWorkspaces} WHERE ${everyplaceWorkspaces.id} = ${workspaceId}) <> ${revision}`

const ownedRevisionMoved = (userId: string, workspaceId: string, revision: number) =>
  sql`(SELECT ${everyplaceWorkspaces.revision} FROM ${everyplaceWorkspaces} WHERE ${everyplaceWorkspaces.id} = ${workspaceId} AND ${everyplaceWorkspaces.userId} = ${userId}) <> ${revision}`

const byKindAndName = (a: { kind: string; name: string }, b: { kind: string; name: string }) =>
  a.kind === b.kind ? Number(a.name > b.name) - Number(a.name < b.name) : Number(a.kind > b.kind) - Number(a.kind < b.kind)

function parseSinceRevision(since?: string | null) {
  if (since === null || since === undefined || !/^\d+$/.test(since)) return null
  const revision = Number(since)
  return Number.isSafeInteger(revision) && String(revision) === since ? revision : null
}

const workspaceItemColumns = {
  id: everyplaceItems.id,
  kind: everyplaceItems.kind,
  name: everyplaceItems.name,
  source: everyplaceItems.source,
  version: everyplaceItems.version,
  updatedAt: everyplaceItems.updatedAt,
  grantId: everyplaceItems.grantId,
  optIn: everyplaceItems.optIn,
  targetDefaults: everyplaceItems.targetDefaults,
}

function parseFilePaths(raw: unknown): string[] | null {
  if (typeof raw !== "string") return null
  const parsed: unknown = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : null
}

const itemFilePathsColumn = sql<string[] | null>`CASE WHEN ${everyplaceItems.files} IS NOT NULL THEN (SELECT json_group_array(key) FROM json_each(${everyplaceItems.files})) END`
  .mapWith(parseFilePaths)
  .as("file_paths")

const skillFrontmatterSql = (unclosed: string) => sql<string>`CASE
  WHEN ${everyplaceItems.kind} <> 'skill'
    OR (
      substr(${everyplaceItems.body}, 1, 4) <> '---' || char(10)
      AND substr(${everyplaceItems.body}, 1, 5) <> '---' || char(13) || char(10)
      AND substr(${everyplaceItems.body}, 1, 5) <> char(65279) || '---' || char(10)
      AND substr(${everyplaceItems.body}, 1, 6) <> char(65279) || '---' || char(13) || char(10)
    )
    THEN ''
  WHEN instr(${everyplaceItems.body}, char(10) || '---' || char(10)) > 0
    THEN CASE
      WHEN instr(substr(${everyplaceItems.body}, 1, instr(${everyplaceItems.body}, char(10) || '---' || char(10)) + 4), char(10) || '---' || char(13) || char(10)) > 0
        THEN substr(${everyplaceItems.body}, 1, instr(substr(${everyplaceItems.body}, 1, instr(${everyplaceItems.body}, char(10) || '---' || char(10)) + 4), char(10) || '---' || char(13) || char(10)) + 5)
      ELSE substr(${everyplaceItems.body}, 1, instr(${everyplaceItems.body}, char(10) || '---' || char(10)) + 4)
    END
  WHEN instr(${everyplaceItems.body}, char(10) || '---' || char(13) || char(10)) > 0
    THEN substr(${everyplaceItems.body}, 1, instr(${everyplaceItems.body}, char(10) || '---' || char(13) || char(10)) + 5)
  WHEN substr(${everyplaceItems.body}, -4) = char(10) || '---'
    THEN ${everyplaceItems.body}
  ELSE ${unclosed}
END`

const inlineSummaryBodySql = sql`(${everyplaceItems.kind} = 'connection'
  OR (${everyplaceItems.kind} = 'instruction' AND ${everyplaceItems.name} = ${readPreferenceName})
  OR (
    ${everyplaceItems.kind} = 'skill'
    AND ${everyplaceItems.source} = ''
    AND ${everyplaceItems.files} IS NULL
    AND ${everyplaceItems.grantId} IS NULL
    AND substr(${everyplaceItems.body}, 1, 4) = '---' || char(10)
    AND instr(${everyplaceItems.body}, char(10) || '---' || char(10)) > 0
    AND instr(substr(${everyplaceItems.body}, 1, instr(${everyplaceItems.body}, char(10) || '---' || char(10))), '# everyplace-workflow: ') > 0
  ))`

function parseOptionalNumber(raw: unknown): number | null {
  return raw === null || raw === undefined ? null : Number(raw)
}

const itemSummaryBodyColumn = sql<string>`CASE WHEN ${inlineSummaryBodySql} THEN ${everyplaceItems.body} ELSE ${skillFrontmatterSql("---\n")} END`.as("body")
const itemSummaryBodyLengthColumn = sql<number | null>`CASE WHEN ${inlineSummaryBodySql} THEN NULL ELSE length(${everyplaceItems.body}) END`
  .mapWith(parseOptionalNumber)
  .as("body_length")

function workspaceItemRows(db: Db, workspaceId: string | SQLWrapper, filesMode?: FilesMode, bodyMode?: BodyMode) {
  if (filesMode === "paths" && bodyMode === "summary") {
    return db.select({
      ...workspaceItemColumns,
      body: itemSummaryBodyColumn,
      bodyLength: itemSummaryBodyLengthColumn,
      filePaths: itemFilePathsColumn,
    }).from(everyplaceItems)
      .where(eq(everyplaceItems.workspaceId, workspaceId))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
  }
  if (filesMode === "paths") {
    return db.select({
      ...workspaceItemColumns,
      body: everyplaceItems.body,
      filePaths: itemFilePathsColumn,
    }).from(everyplaceItems)
      .where(eq(everyplaceItems.workspaceId, workspaceId))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
  }
  if (bodyMode === "summary") {
    return db.select({
      ...workspaceItemColumns,
      body: itemSummaryBodyColumn,
      bodyLength: itemSummaryBodyLengthColumn,
      files: everyplaceItems.files,
    }).from(everyplaceItems)
      .where(eq(everyplaceItems.workspaceId, workspaceId))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
  }
  return itemRows(db, workspaceId)
}

function workspaceItemsQuery(db: Db, userId: string, workspaceId: string, since?: string | null, filesMode?: FilesMode, bodyMode?: BodyMode) {
  const sinceRevision = parseSinceRevision(since)
  if (sinceRevision === null) return workspaceItemRows(db, workspaceId, filesMode, bodyMode)
  // One D1 batch round-trip either way. `since` omits bodies and files in SQL while it matches the stored revision.
  const changed = ne(everyplaceWorkspaces.revision, sinceRevision)
  const sinceBody = bodyMode === "summary"
    ? sql<string>`CASE WHEN ${changed} THEN (CASE WHEN ${inlineSummaryBodySql} THEN ${everyplaceItems.body} ELSE ${skillFrontmatterSql("---\n")} END) ELSE '' END`.as("body")
    : sql<string>`CASE WHEN ${changed} THEN ${everyplaceItems.body} ELSE '' END`.as("body")
  const sinceBodyLength = sql<number | null>`CASE WHEN ${changed} AND NOT (${inlineSummaryBodySql}) THEN length(${everyplaceItems.body}) END`
    .mapWith(parseOptionalNumber)
    .as("body_length")
  const sinceFilePaths = sql<string[] | null>`CASE WHEN ${changed} AND ${everyplaceItems.files} IS NOT NULL THEN (SELECT json_group_array(key) FROM json_each(${everyplaceItems.files})) END`
    .mapWith(parseFilePaths)
    .as("file_paths")
  if (filesMode === "paths" && bodyMode === "summary") {
    return db.select({
      ...workspaceItemColumns,
      body: sinceBody,
      bodyLength: sinceBodyLength,
      filePaths: sinceFilePaths,
    }).from(everyplaceItems)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceItems.workspaceId))
      .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
  }
  if (filesMode === "paths") {
    return db.select({
      ...workspaceItemColumns,
      body: sinceBody,
      filePaths: sinceFilePaths,
    }).from(everyplaceItems)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceItems.workspaceId))
      .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
  }
  if (bodyMode === "summary") {
    return db.select({
      ...workspaceItemColumns,
      body: sinceBody,
      bodyLength: sinceBodyLength,
      files: sql`CASE WHEN ${changed} THEN ${everyplaceItems.files} END`.mapWith(everyplaceItems.files).as("files"),
    }).from(everyplaceItems)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceItems.workspaceId))
      .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
  }
  return db.select({
    ...workspaceItemColumns,
    body: sinceBody,
    files: sql`CASE WHEN ${changed} THEN ${everyplaceItems.files} END`.mapWith(everyplaceItems.files).as("files"),
  }).from(everyplaceItems)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceItems.workspaceId))
    .where(and(eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
}

function workspaceChangedItemsQuery(db: Db, userId: string, workspaceId: string, haveRevision: number, filesMode?: FilesMode, bodyMode?: BodyMode) {
  const whereChanged = and(
    eq(everyplaceItems.workspaceId, workspaceId),
    gt(everyplaceItems.revision, haveRevision),
    ownedRevisionMoved(userId, workspaceId, haveRevision),
  )
  if (filesMode === "paths" && bodyMode === "summary") {
    return db.select({
      ...workspaceItemColumns,
      body: itemSummaryBodyColumn,
      bodyLength: itemSummaryBodyLengthColumn,
      filePaths: itemFilePathsColumn,
    }).from(everyplaceItems).where(whereChanged)
  }
  if (filesMode === "paths") {
    return db.select({
      ...workspaceItemColumns,
      body: everyplaceItems.body,
      filePaths: itemFilePathsColumn,
    }).from(everyplaceItems).where(whereChanged)
  }
  if (bodyMode === "summary") {
    return db.select({
      ...workspaceItemColumns,
      body: itemSummaryBodyColumn,
      bodyLength: itemSummaryBodyLengthColumn,
      files: everyplaceItems.files,
    }).from(everyplaceItems).where(whereChanged)
  }
  return db.select({
    ...workspaceItemColumns,
    body: everyplaceItems.body,
    files: everyplaceItems.files,
  }).from(everyplaceItems).where(whereChanged)
}

function workspaceItemTargetsQuery(db: Db, userId: string, workspaceId: string, haveRevision: number) {
  // Use the owned workspace as the index key. An idle poll yields a NULL key,
  // so SQLite skips the target seek entirely.
  const changedWorkspace = db.select({ id: everyplaceWorkspaces.id })
    .from(everyplaceWorkspaces)
    .where(and(
      eq(everyplaceWorkspaces.id, workspaceId),
      eq(everyplaceWorkspaces.userId, userId),
      ne(everyplaceWorkspaces.revision, haveRevision),
    ))
  return db.select({
    id: everyplaceItems.id,
    kind: everyplaceItems.kind,
    optIn: everyplaceItems.optIn,
    targetDefaults: everyplaceItems.targetDefaults,
  }).from(everyplaceItems)
    .where(eq(everyplaceItems.workspaceId, changedWorkspace))
    .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
}

type WorkspaceItemRow = Omit<ItemRow, "files"> & {
  files?: ItemRow["files"]
  filePaths?: string[] | null
  bodyLength?: number | null
  targetDefaults: typeof everyplaceItems.$inferSelect.targetDefaults
}

function buildWorkspaceItems(rows: WorkspaceItemRow[], revision: number, since?: string | null) {
  if (since === String(revision)) return null
  return rows.map(toWorkspaceItem)
}

function toWorkspaceItem(row: WorkspaceItemRow): Item {
  const { id, kind, name, body, source, version, updatedAt } = row
  return {
    id, kind, name, body, source, version, updatedAt,
    ...(row.bodyLength !== undefined && row.bodyLength !== null
      ? { bodyDeferred: true, bodyLength: row.bodyLength }
      : {}),
    ...(row.files
      ? { files: row.files, managed: true }
      : row.filePaths !== undefined && row.filePaths !== null
        ? { filePaths: row.filePaths, managed: true }
        : {}),
    ...(row.grantId && { shared: true }),
    ...(row.optIn && { optIn: true }),
    ...(row.targetDefaults && { targetDefaults: row.targetDefaults }),
  }
}

export function getWorkspace(db: Db, userId: string, workspaceId: string): Promise<WorkspaceUpdate & { items: Item[] }>
export function getWorkspace(db: Db, userId: string, workspaceId: string, since: string | null): Promise<WorkspaceUpdate>
export async function getWorkspace(db: Db, userId: string, workspaceId: string, since?: string | null) {
  const [owned, rows, machines, exclusions] = await batchQueries(db, [
    () => db.select({ ...workspaceColumns, modelRules: everyplaceWorkspaces.modelRules })
      .from(everyplaceWorkspaces)
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId))),
    () => workspaceItemsQuery(db, userId, workspaceId, since),
    () => workspaceMachines(db, workspaceId),
    () => workspaceExclusions(db, workspaceId),
  ] as const)
  const workspace = owned[0]
  if (!workspace) throw notFound()
  return buildWorkspaceUpdate(workspace, rows, buildWorkspaceItems(rows, workspace.revision, since), machines, exclusions)
}

function workspaceOwnInventoryQuery(db: Db, userId: string, workspaceId: string | SQLWrapper) {
  return db.select({
    workspace: { ...workspaceColumns, modelRules: everyplaceWorkspaces.modelRules },
    inventory: { version: connectionInventory.version, apps: connectionInventory.apps },
  }).from(everyplaceWorkspaces)
    .leftJoin(connectionInventory, eq(connectionInventory.workspaceId, everyplaceWorkspaces.id))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
}

type WorkspaceOwnInventoryRow = Awaited<ReturnType<typeof workspaceOwnInventoryQuery>>[number]

/** Query thunks for a full workspace detail load, usable with a concrete id or a scalar subquery inside one D1 batch. */
export function workspaceDetailQueries(db: Db, userId: string, workspaceId: string | SQLWrapper, filesMode?: FilesMode, bodyMode?: BodyMode) {
  return [
    () => workspaceOwnInventoryQuery(db, userId, workspaceId),
    () => workspaceItemRows(db, workspaceId, filesMode, bodyMode),
    () => workspaceMachinesRaw(db, workspaceId),
    () => workspaceExclusions(db, workspaceId),
  ] as const
}

type DirtyBlobTag = { id: string; previous: string | null; next: string }

async function backfillMachineBlobTags(db: Db, dirty: readonly DirtyBlobTag[]) {
  if (!dirty.length) return
  await batchQueries(db, dirty.map(({ id, previous, next }) => () =>
    db.update(everyplaceMachines)
      .set({ blobTag: next })
      .where(and(
        eq(everyplaceMachines.id, id),
        previous === null ? isNull(everyplaceMachines.blobTag) : eq(everyplaceMachines.blobTag, previous),
      )),
  ))
}

function assembleWorkspaceWithInventory(
  row: WorkspaceOwnInventoryRow,
  changedRows: WorkspaceItemRow[],
  targetRows: Pick<typeof everyplaceItems.$inferSelect, "id" | "kind" | "optIn" | "targetDefaults">[],
  machines: Awaited<ReturnType<typeof workspaceMachinesRaw>>,
  exclusions: Awaited<ReturnType<typeof workspaceExclusions>>,
  options: { since?: string | null; have?: string | null; haveRevision: number | null; heldBlobs?: ReturnType<typeof parseHeldTags>; targets?: string | null },
) {
  const { revision } = row.workspace
  const { since, have, haveRevision, heldBlobs = null, targets } = options
  const delta = haveRevision !== null && haveRevision < revision
  const idle = haveRevision === revision
  const inventory = row.inventory ?? { version: 0, apps: [] }
  const heldTargets = idle ? null : parseHeldTargets(targets)
  const exclusionsByMachine = idle ? null : Map.groupBy(exclusions, e => e.machineId)
  const dirty: DirtyBlobTag[] = []
  const tagged = machines.map(entry => {
    const warmTag = isWarmBlobTag(entry.machine.blobTag) ? entry.machine.blobTag : null
    const tag = warmTag ?? machineBlobTag(entry.machine)
    if (!warmTag) dirty.push({ id: entry.machine.id, previous: entry.machine.blobTag, next: tag })
    return {
      ...entry,
      tag,
      targetTag: idle ? "" : machineTargetsTag(exclusionsByMachine?.get(entry.machine.id) ?? []),
    }
  })
  const allBlobsMatched = heldBlobs?.all !== null && heldBlobs?.all !== undefined
    && tagged.length > 0
    && heldBlobs.all === combinedMachineBlobsTag(tagged.map(({ machine, tag }) => [machine.id, tag]))
  const allTargetsMatched = !idle && heldTargets?.all !== null && heldTargets?.all !== undefined
    && tagged.length > 0
    && heldTargets.all === combinedMachineBlobsTag(tagged.map(({ machine, targetTag }) => [machine.id, targetTag]))
  const machineIds = new Set(tagged.map(({ machine }) => machine.id))
  const jobsCutoff = Date.now() - 7 * 86_400_000
  const items = delta ? null : buildWorkspaceItems(changedRows, revision, have ?? since)
  let everyBlobOmitted = tagged.length > 0
  let everyTargetOmitted = tagged.length > 0
  const builtMachines = tagged.map(({ machine: m, jobsAt, tag, targetTag }): MachineUpdate => {
    const omitBlobs = m.blobsMatched || allBlobsMatched || heldBlobs?.byId.get(m.id) === tag
    if (!omitBlobs) everyBlobOmitted = false
    const omitTargets = idle || allTargetsMatched || heldTargets?.byId.get(m.id) === targetTag
    if (!omitTargets) everyTargetOmitted = false
    const choices = omitTargets ? [] : exclusionsByMachine?.get(m.id) ?? []
    const byItem = omitTargets ? null : Map.groupBy(choices, e => e.itemId)
    return {
      ...machineLiveFields(m, jobsAt, jobsCutoff),
      ...(!omitTargets && {
        exclusions: targetRows.flatMap(item => excludedAgents(item, byItem!).map(agent => ({ itemId: item.id, agent }))),
        overrides: choices.filter(e => !e.automatic).map(({ itemId, agent }) => ({ itemId, agent })),
      }),
      ...(!omitBlobs && {
        icon: machineDisplayIcon(row.workspace.id, m.id, m.icon, tag),
        doctor: parseJson<Machine["doctor"]>(m.doctor),
        modelReport: parseJson<Machine["modelReport"]>(m.modelReport),
        agentFiles: parseJson<Machine["agentFiles"]>(m.agentFiles),
      }),
    }
  })
  const update = {
    ...workspaceHeader(row.workspace, machineIds),
    items,
    machines: builtMachines,
    inventory,
    ...(!everyBlobOmitted && { blobTags: tagged.map(({ tag }) => tag) }),
    ...(!everyTargetOmitted && { targetTags: tagged.map(({ targetTag }) => targetTag) }),
  }
  return {
    update: delta ? { ...update, delta: { items: changedRows.toSorted(byKindAndName).map(toWorkspaceItem), count: targetRows.length } } : update,
    dirty,
  }
}

/** Builds a full workspace detail payload matching `getWorkspaceWithInventory` from pre-batched query rows. */
export async function buildWorkspaceWithInventory(
  db: Db,
  row: WorkspaceOwnInventoryRow,
  rows: WorkspaceItemRow[],
  machines: Awaited<ReturnType<typeof workspaceMachinesRaw>>,
  exclusions: Awaited<ReturnType<typeof workspaceExclusions>>,
) {
  const { update, dirty } = assembleWorkspaceWithInventory(row, rows, rows, machines, exclusions, { haveRevision: null })
  await backfillMachineBlobTags(db, dirty)
  return update
}

/**
 * `since` is the revision whose items the caller holds: when it still matches, `items` is null.
 *
 * `have` says the caller holds the whole workspace at that revision. A match reads and sends no items and no computer
 * `exclusions` or `overrides`. After that revision, `items` is null and `delta` carries the items written since, with
 * the number of items there are now: the caller that ends with another number missed a removal and reads in full.
 *
 * `blobs` carries the per-machine static blob digests (`id:tag,...`, or `*:combined`) the caller already holds. Any
 * computer whose stored blobs still hash to the same digest omits `icon`, `doctor`, `modelReport` and `agentFiles`
 * from the response without parsing them.
 *
 * `targets` carries the per-machine `skill_exclusions` digests (`v2:id:tag,...`, or `v2:*:combined`) the caller already
 * holds. Any computer whose `skill_exclusions` still hash to the same digest omits `exclusions` and `overrides` on delta
 * polls without expanding them; the client derives effective exclusions from its merged items.
 */
export async function getWorkspaceWithInventory(db: Db, userId: string, workspaceId: string, since?: string | null, have?: string | null, blobs?: string | null, targets?: string | null, filesMode?: FilesMode, bodyMode?: BodyMode) {
  const haveRevision = parseSinceRevision(have)
  const heldBlobs = parseHeldTags(blobs)
  const heldBlobsJson = heldBlobs && heldBlobs.all === null && heldBlobs.byId.size > 0
    ? JSON.stringify(Object.fromEntries(heldBlobs.byId))
    : null
  const ownQuery = () => workspaceOwnInventoryQuery(db, userId, workspaceId)
  let owned: Awaited<ReturnType<typeof ownQuery>>
  let changedRows: WorkspaceItemRow[]
  let targetRows: Pick<typeof everyplaceItems.$inferSelect, "id" | "kind" | "optIn" | "targetDefaults">[]
  let machines: Awaited<ReturnType<typeof workspaceMachinesRaw>>
  let exclusions: Awaited<ReturnType<typeof workspaceExclusions>>
  if (haveRevision !== null) {
    ;[owned, changedRows, targetRows, machines, exclusions] = await batchQueries(db, [
      ownQuery,
      () => workspaceChangedItemsQuery(db, userId, workspaceId, haveRevision, filesMode, bodyMode),
      () => workspaceItemTargetsQuery(db, userId, workspaceId, haveRevision),
      () => workspaceMachinesRaw(db, workspaceId, heldBlobsJson),
      () => workspaceExclusions(db, workspaceId, have),
    ] as const)
  } else {
    ;[owned, changedRows, machines, exclusions] = await batchQueries(db, [
      ownQuery,
      () => workspaceItemsQuery(db, userId, workspaceId, since, filesMode, bodyMode),
      () => workspaceMachinesRaw(db, workspaceId, heldBlobsJson),
      () => workspaceExclusions(db, workspaceId),
    ] as const)
    targetRows = changedRows
  }
  const row = owned[0]
  if (!row) throw notFound()
  // No revision this database has handed out: the caller's copy is not from here.
  if (haveRevision !== null && haveRevision > row.workspace.revision) return getWorkspaceWithInventory(db, userId, workspaceId, undefined, undefined, undefined, undefined, filesMode, bodyMode)
  const { update, dirty } = assembleWorkspaceWithInventory(row, changedRows, targetRows, machines, exclusions, { since, have, haveRevision, heldBlobs, targets })
  await backfillMachineBlobTags(db, dirty)
  return update
}

export async function getWorkspaceSummary(db: Db, userId: string, workspaceId: string) {
  const [owned, rows, machines, exclusions] = await batchQueries(db, [
    () => db.select({ ...workspaceColumns, modelRules: everyplaceWorkspaces.modelRules })
      .from(everyplaceWorkspaces)
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId))),
    () => db.select({
      id: everyplaceItems.id, name: everyplaceItems.name, kind: everyplaceItems.kind,
      version: everyplaceItems.version, updatedAt: everyplaceItems.updatedAt,
      optIn: everyplaceItems.optIn, targetDefaults: everyplaceItems.targetDefaults,
    }).from(everyplaceItems)
      .where(eq(everyplaceItems.workspaceId, workspaceId))
      .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name)),
    // Icons, model reports and agent files can add hundreds of KB per computer, and `everyplace.show` promises none of them.
    () => db.select({ machine: { ...workspaceMachineLiveColumns, doctor: everyplaceMachines.doctor }, jobsAt: computerJobs.reportedAt }).from(everyplaceMachines)
      .leftJoin(computerJobs, eq(computerJobs.machineId, everyplaceMachines.id))
      .where(eq(everyplaceMachines.workspaceId, workspaceId)).orderBy(asc(everyplaceMachines.createdAt)),
    () => workspaceExclusions(db, workspaceId),
  ] as const)
  const workspace = owned[0]
  if (!workspace) throw notFound()
  const items = rows.map(({ id, name, kind, version, updatedAt }) => ({ id, name, kind, version, updatedAt }))
  const summary = buildWorkspaceUpdate(workspace, rows, items,
    machines.map(({ machine, jobsAt }) => ({ machine: { ...machine, icon: null, modelReport: null, agentFiles: null }, jobsAt })), exclusions)
  return { ...summary, machines: summary.machines.map(({ icon: _icon, modelReport: _modelReport, agentFiles: _agentFiles, ...machine }) => machine) }
}

export async function getItem(db: Db, userId: string, workspaceId: string, itemId: string): Promise<Item | null> {
  const [row] = await db.select({ workspaceId: everyplaceWorkspaces.id, item: everyplaceItems })
    .from(everyplaceWorkspaces)
    .leftJoin(everyplaceItems, and(eq(everyplaceItems.workspaceId, everyplaceWorkspaces.id), eq(everyplaceItems.id, itemId)))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw notFound()
  if (!row.item) return null
  return { ...toItem(row.item), ...(row.item.targetDefaults && { targetDefaults: row.item.targetDefaults }) }
}

export async function listConnections(db: Db, userId: string, workspaceId: string) {
  const rows = await db.select({
    workspaceId: everyplaceWorkspaces.id,
    name: everyplaceItems.name,
    body: everyplaceItems.body,
  }).from(everyplaceWorkspaces)
    .leftJoin(everyplaceItems, and(eq(everyplaceItems.workspaceId, everyplaceWorkspaces.id), eq(everyplaceItems.kind, "connection")))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    .orderBy(asc(everyplaceItems.name))
  if (!rows.length) throw notFound()
  return rows.flatMap(row => row.name !== null && row.body !== null ? [{ name: row.name, body: row.body }] : [])
}

export async function getDoctorWorkspace(db: Db, userId: string, workspaceId: string, agentAccessOnly = false) {
  const [owned, rows, machines, exclusions] = await batchQueries(db, [
    () => db.select({ revision: everyplaceWorkspaces.revision }).from(everyplaceWorkspaces)
      .where(and(
        eq(everyplaceWorkspaces.id, workspaceId),
        eq(everyplaceWorkspaces.userId, userId),
        agentAccessOnly ? ne(everyplaceWorkspaces.agentAccess, "off") : undefined,
      )),
    () => db.select({
      id: everyplaceItems.id,
      kind: everyplaceItems.kind,
      name: everyplaceItems.name,
      body: skillFrontmatterSql("").as("body"),
      bodyLength: sql<number>`length(${everyplaceItems.body})`.mapWith(Number).as("body_length"),
    })
      .from(everyplaceItems)
      .where(and(eq(everyplaceItems.workspaceId, workspaceId), inArray(everyplaceItems.kind, ["skill", "instruction"]))),
    () => db.select({
      id: everyplaceMachines.id, name: everyplaceMachines.name, revision: everyplaceMachines.revision,
      lastSeen: everyplaceMachines.lastSeen, conflict: everyplaceMachines.conflict,
      diskFree: everyplaceMachines.diskFree, memoryFree: everyplaceMachines.memoryFree,
      setup: everyplaceMachines.setup, doctor: everyplaceMachines.doctor,
      // Doctor never reads shared file text, which can reach 100 KB per computer, so it stays in the database.
      agentFiles: sql<Machine["agentFiles"]>`CASE WHEN ${everyplaceMachines.agentFiles} IS NOT NULL THEN (
        SELECT json_group_array(json_remove(value, '$.instructions.text', '$.memory.indexes')) FROM json_each(${everyplaceMachines.agentFiles})
      ) END`.mapWith(everyplaceMachines.agentFiles).as("agent_files"),
    }).from(everyplaceMachines)
      .where(eq(everyplaceMachines.workspaceId, workspaceId))
      .orderBy(asc(everyplaceMachines.createdAt)),
    () => db.select({ machineId: skillExclusions.machineId, itemId: skillExclusions.itemId, agent: skillExclusions.agent })
      .from(skillExclusions)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, skillExclusions.machineId))
      .innerJoin(everyplaceItems, eq(everyplaceItems.id, skillExclusions.itemId))
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceItems.kind, "instruction"))),
  ] as const)
  const workspace = owned[0]
  if (!workspace) throw agentAccessOnly ? new HTTPError({ status: 404, message: "Profile unavailable." }) : notFound()
  const byMachine = Map.groupBy(exclusions, e => e.machineId)
  return {
    revision: workspace.revision,
    items: rows.map(({ bodyLength, ...row }) => ({ ...row, bodyLength, source: "", version: 0, updatedAt: 0 })),
    machines: machines.map((m): Machine => ({
      ...m,
      icon: null, accountSelection: null, skillsOnly: false, skillFiles: false, skillTargets: false, connectionTargets: false,
      overrides: [], jobs: [], sharesJobs: false, load: null, modelReport: null, tailscale: null,
      exclusions: (byMachine.get(m.id) ?? []).map(({ itemId, agent }) => ({ itemId, agent })),
    })),
  }
}

export async function saveModelRule(db: Db, userId: string, workspaceId: string, edit: InferOutput<typeof ModelEdit>, by: Actor = OWNER) {
  const [owned, machines] = await batchQueries(db, [
    () => db.select({ ...workspaceColumns, modelRules: everyplaceWorkspaces.modelRules })
      .from(everyplaceWorkspaces)
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId))),
    () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(eq(everyplaceMachines.workspaceId, workspaceId)),
  ] as const)
  const workspace = owned[0]
  if (!workspace) throw notFound()
  const { machineId, target, defaults, remove } = edit
  const { revision } = workspace
  const stale = () => new HTTPError({ status: 409, message: "The profile changed. Reload your settings and try again." })
  if (revision !== edit.revision) throw stale()
  const paired = new Set(machines.map(m => m.id))
  if (machineId && !paired.has(machineId)) throw new HTTPError({ status: 404, message: "No computer with that id." })
  const rules = (workspace.modelRules ?? []).filter(rule =>
    (!rule.machineId || paired.has(rule.machineId)) && (rule.machineId !== machineId || rule.target !== target))
  if (!remove) rules.push({ machineId, target, defaults })
  if (rules.length > 128) throw new HTTPError({ status: 400, message: "A profile can have up to 128 model settings." })
  const [updated] = await withHistory(db, () => db.update(everyplaceWorkspaces)
    .set({ modelRules: rules, revision: revision + 1 })
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId), eq(everyplaceWorkspaces.revision, revision)))
    .returning({ revision: everyplaceWorkspaces.revision }),
  { workspaceId, type: "models.changed", data: { target, removed: !!remove }, subject: machineId ? `machine:${machineId}` : undefined, machineId }, by)
  if (!updated) throw stale()
  return updated
}

/** An unchanged library still needs a fresh revision to make watchers reapply missing files. */
export async function requestSync(db: Db, userId: string, workspaceId: string, by: Actor = OWNER) {
  const [updated] = await withHistory(db, () => db.update(everyplaceWorkspaces)
    .set({ revision: sql`${everyplaceWorkspaces.revision} + 1` })
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    .returning({ revision: everyplaceWorkspaces.revision }),
  { workspaceId, type: "workspace.sync.requested", data: {} }, by)
  if (!updated) throw notFound()
  return updated
}

/**
 * The Workspace instructions switch turns an agent off one instruction at a time, so a new
 * instruction stays off for agents with all shared instructions off. If there are no shared
 * instructions yet, only an explicit exclusion from an opt-in instruction counts.
 */
function keepInstructionsOffStatement(db: Db, workspaceId: string, itemId: string, machineId?: string) {
  const off = sql`
    WITH instructions AS (
      SELECT id, opt_in FROM ${everyplaceItems} WHERE workspace_id = ${workspaceId} AND kind = 'instruction' AND id <> ${itemId}
    ), shared_count AS (SELECT count(*) AS total FROM instructions WHERE NOT opt_in)
    SELECT exclusions.machine_id, exclusions.agent FROM skill_exclusions AS exclusions
      JOIN instructions ON instructions.id = exclusions.item_id CROSS JOIN shared_count
    WHERE (NOT instructions.opt_in OR (shared_count.total = 0 AND NOT exclusions.automatic))
    GROUP BY exclusions.machine_id, exclusions.agent, shared_count.total
    HAVING shared_count.total = 0 OR count(*) = shared_count.total`
  return machineId
    ? () => db.run(sql`DELETE FROM skill_exclusions WHERE machine_id = ${machineId} AND item_id = ${itemId}
        AND (machine_id, agent) NOT IN (${off})`)
    : () => db.run(sql`INSERT OR IGNORE INTO skill_exclusions (machine_id, item_id, agent)
        SELECT machine_id, ${itemId}, agent FROM (${off})
        WHERE EXISTS (SELECT 1 FROM ${everyplaceItems} WHERE ${everyplaceItems.id} = ${itemId})`)
}

const workspaceInventoryQuery = (db: Db, workspaceId: string) =>
  db.select({ apps: connectionInventory.apps }).from(connectionInventory)
    .where(eq(connectionInventory.workspaceId, workspaceId))

const workspaceInventoryForSyncQuery = (db: Db, workspaceId: string) =>
  db.select({ apps: connectionInventory.apps }).from(connectionInventory)
    .where(and(
      eq(connectionInventory.workspaceId, workspaceId),
      exists(
        db.select({ id: everyplaceItems.id }).from(everyplaceItems)
          .where(and(
            eq(everyplaceItems.workspaceId, workspaceId),
            eq(everyplaceItems.kind, "instruction"),
            eq(everyplaceItems.name, readPreferenceName),
          )),
      ),
    ))

type PreferenceConnection = { id: string; kind: string; name: string; version: number; body: string }

function parsePreferenceConnections(raw: unknown): PreferenceConnection[] {
  if (typeof raw !== "string") return []
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) return []
  const out: PreferenceConnection[] = []
  for (const entry of parsed) {
    if (
      entry && typeof entry === "object"
      && "id" in entry && typeof entry.id === "string"
      && "kind" in entry && typeof entry.kind === "string"
      && "name" in entry && typeof entry.name === "string"
      && "version" in entry && typeof entry.version === "number"
      && "body" in entry && typeof entry.body === "string"
    ) {
      out.push({ id: entry.id, kind: entry.kind, name: entry.name, version: entry.version, body: entry.body })
    }
  }
  return out
}

const workspaceInventoryWithConnectionsQuery = (db: Db, workspaceId: string, machineId: string) =>
  db.select({
    apps: connectionInventory.apps,
    connections: sql<PreferenceConnection[]>`(
      SELECT json_group_array(json_object('id', id, 'kind', kind, 'name', name, 'version', version, 'body', body))
      FROM ${everyplaceItems}
      WHERE workspace_id = ${workspaceId}
        AND kind = 'connection'
        AND EXISTS (
          SELECT 1 FROM ${everyplaceItems} AS pref
          WHERE pref.workspace_id = ${workspaceId}
            AND pref.kind = 'instruction'
            AND pref.name = ${readPreferenceName}
            AND json_extract(pref.read_preference, '$.machineId') = ${machineId}
        )
    )`.mapWith(parsePreferenceConnections).as("connections"),
  }).from(connectionInventory)
    .where(eq(connectionInventory.workspaceId, workspaceId))

function firstImportProfile(rows: unknown): string | undefined {
  if (!Array.isArray(rows) || !rows.length) return undefined
  const first: unknown = rows[0]
  if (first && typeof first === "object" && "importProfile" in first && typeof first.importProfile === "string") {
    return first.importProfile
  }
  return undefined
}

function verifyCreatePreference(
  profile: string,
  input: ItemInput,
  inventoryRows: Awaited<ReturnType<typeof workspaceInventoryQuery>>,
  connections: Awaited<ReturnType<typeof connectionRowsForPreference>>,
): ReadPreferenceSelection {
  const conflict = () => new HTTPError({ status: 409, message: "Refresh the verified reads in Connections before saving this preference." })
  const machineId = input.machineId
  if (input.kind !== "instruction" || input.name !== readPreferenceName || !machineId || input.profile !== profile) throw conflict()
  const apps = verifiedReads(inventoryRows[0]?.apps ?? [], connections)
  if (!apps.length || input.body !== readPreference(apps, profile, machineId)) throw conflict()
  return { machineId, apps: apps.map(({ slug, itemId, readVersion }) => ({ slug, itemId, readVersion })) }
}

async function preferenceSelection(db: Db, workspaceId: string, profile: string, input: ItemInput): Promise<ReadPreferenceSelection | undefined> {
  const [previous] = input.id ? await db.select({
    name: everyplaceItems.name,
    optIn: everyplaceItems.optIn,
    selection: everyplaceItems.readPreference,
    body: sql<string>`CASE WHEN ${everyplaceItems.optIn} = 1 AND ${everyplaceItems.name} = ${readPreferenceName} AND ${everyplaceItems.readPreference} IS NULL THEN ${everyplaceItems.body} ELSE '' END`,
  }).from(everyplaceItems).where(and(eq(everyplaceItems.id, input.id), eq(everyplaceItems.workspaceId, workspaceId))) : []
  const managed = previous?.selection || (previous?.optIn && previous.name === readPreferenceName)
  if (!managed && !(input.machineId && input.name === readPreferenceName)) return
  const machineId = input.id ? previous?.selection?.machineId ?? readPreferenceComputer(previous?.body ?? "") : input.machineId
  const conflict = () => new HTTPError({ status: 409, message: "Refresh the verified reads in Connections before saving this preference." })
  if (input.kind !== "instruction" || input.name !== readPreferenceName || !machineId || input.profile !== profile) throw conflict()
  const [inventoryRows, connections] = await batchQueries(db, [
    () => workspaceInventoryQuery(db, workspaceId),
    () => connectionRowsForPreference(db, workspaceId),
  ] as const)
  const apps = verifiedReads(inventoryRows[0]?.apps ?? [], connections)
  if (!apps.length || input.body !== readPreference(apps, profile, machineId)) throw conflict()
  return { machineId, apps: apps.map(({ slug, itemId, readVersion }) => ({ slug, itemId, readVersion })) }
}

/** Creates an item without `id`, or updates one when `version` matches the stored one; else 409 with the stored item. */
export async function saveItem(db: Db, userId: string, workspaceId: string, input: ItemInput, writer?: SkillWriter, owned = false, by?: Actor): Promise<Item> {
  const actor = by ?? (writer ? agentActor(writer.client, writer.agent) : OWNER)
  const checkCreatePreference = !input.id && Boolean(input.machineId) && input.name === readPreferenceName
  const checkPreference = Boolean(input.id) && input.kind === "instruction" && input.name === readPreferenceName
  const needWorkspace = !owned || input.profile !== undefined || checkCreatePreference || checkPreference
  const now = Date.now()
  const source = input.source ?? ""
  const authorship = (subject: string) => input.kind === "skill"
    ? skillActions[input.id ? "skill.updated" : "skill.created"]({ subject, at: now, principal: { id: userId }, ...writer })
    : null

  // Single-RTT create when no computer target is involved: check ownership/profile and insert atomically.
  if (!input.id && !input.machineId && needWorkspace) {
    const row = { id: newId("it_"), workspaceId, kind: input.kind, name: input.name, body: input.body, source, version: 1, updatedAt: now }
    const authAction = authorship(row.id)
    const authJson = authAction ? JSON.stringify(authAction) : null
    const after = row.kind === "instruction" ? [keepInstructionsOffStatement(db, workspaceId, row.id)] : []
    const wsMatch = and(
      eq(everyplaceWorkspaces.id, workspaceId),
      owned ? undefined : eq(everyplaceWorkspaces.userId, userId),
    )
    const insertMatch = and(
      wsMatch,
      input.profile !== undefined ? eq(everyplaceWorkspaces.importProfile, input.profile) : undefined,
    )
    const { before: [wsRows], result: created } = await runWithBatchHooks(
      db,
      [() => db.select({ importProfile: everyplaceWorkspaces.importProfile }).from(everyplaceWorkspaces).where(wsMatch)],
      [],
      d => withHistory(d, () => db.all<{ id: string }>(sql`
        INSERT OR IGNORE INTO ${everyplaceItems} (id, workspace_id, kind, name, body, source, version, updated_at, authorship, opt_in)
        SELECT ${row.id}, ${everyplaceWorkspaces.id}, ${row.kind}, ${row.name}, ${row.body}, ${row.source}, 1, ${now}, ${authJson}, 0
        FROM ${everyplaceWorkspaces}
        WHERE ${insertMatch}
        RETURNING id
      `), { workspaceId, type: "item.created", data: { kind: row.kind, version: 1 }, subject: `item:${row.id}`, label: row.name, at: now }, actor, ...after),
    )
    const importProfile = firstImportProfile(wsRows)
    if (importProfile === undefined) throw notFound()
    if (input.profile !== undefined && input.profile !== importProfile) {
      throw new HTTPError({ status: 409, message: "This import targets a different profile." })
    }
    if (!created[0]) {
      throw new HTTPError({ status: 409, message: nameInUse(input) })
    }
    return { id: row.id, kind: row.kind, name: row.name, body: row.body, source: row.source, version: 1, updatedAt: now }
  }

  let workspace: { importProfile: string } | null = null
  let machineExists = !input.machineId
  let prefInventory: Awaited<ReturnType<typeof workspaceInventoryQuery>> | undefined
  let prefConnections: Awaited<ReturnType<typeof connectionRowsForPreference>> | undefined

  if (!input.id && needWorkspace && input.machineId) {
    const machineId = input.machineId
    const wsQuery = () => db.select({ importProfile: everyplaceWorkspaces.importProfile }).from(everyplaceWorkspaces)
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    const machineQuery = () => db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, machineId)))
    if (checkCreatePreference) {
      const [wsRows, machineRows, invRows, connRows] = await batchQueries(db, [
        wsQuery,
        machineQuery,
        () => workspaceInventoryQuery(db, workspaceId),
        () => connectionRowsForPreference(db, workspaceId),
      ] as const)
      workspace = wsRows[0] ?? null
      machineExists = Boolean(machineRows[0])
      prefInventory = invRows
      prefConnections = connRows
    } else {
      const [wsRows, machineRows] = await batchQueries(db, [wsQuery, machineQuery] as const)
      workspace = wsRows[0] ?? null
      machineExists = Boolean(machineRows[0])
    }
    if (!workspace) throw notFound()
  } else {
    workspace = needWorkspace ? await ownWorkspace(db, userId, workspaceId) : null
  }
  if (input.profile !== undefined && input.profile !== workspace!.importProfile) {
    throw new HTTPError({ status: 409, message: "This import targets a different profile." })
  }
  let saved: Item | undefined
  try {
    if (!input.id) {
      const row = { id: newId("it_"), workspaceId, kind: input.kind, name: input.name, body: input.body, source, version: 1, updatedAt: now }
      if (input.machineId && !machineExists) {
        if (!needWorkspace) {
          const [machine] = await db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
            .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, input.machineId)))
          machineExists = Boolean(machine)
        }
        if (!machineExists) throw new HTTPError({ status: 404, message: "No computer with that id in this profile." })
      }
      const readPreference = checkCreatePreference
        ? (prefInventory && prefConnections
            ? verifyCreatePreference(workspace!.importProfile, input, prefInventory, prefConnections)
            : await preferenceSelection(db, workspaceId, workspace!.importProfile, input))
        : undefined
      const after = row.kind === "instruction" ? [keepInstructionsOffStatement(db, workspaceId, row.id, input.machineId)] : []
      const [created] = await withHistory(db, () => db.insert(everyplaceItems).values({ ...row, authorship: authorship(row.id), optIn: !!input.machineId, readPreference }).returning(),
        { workspaceId, type: "item.created", data: { kind: row.kind, version: 1 }, subject: `item:${row.id}`, label: row.name, at: now }, actor, ...after)
      saved = toItem(created!)
    } else {
      if (input.version === undefined) throw new HTTPError({ status: 400, message: "Pass the version you edited." })
      const readPreference = checkPreference ? await preferenceSelection(db, workspaceId, workspace!.importProfile, input) : undefined
      const [row] = await withHistory(db, () => db
        .update(everyplaceItems)
        .set({ kind: input.kind, name: input.name, body: input.body, source, version: input.version! + 1, updatedAt: now, readPreference, authorship: authorship(input.id!) })
        .where(and(
          eq(everyplaceItems.id, input.id!),
          eq(everyplaceItems.workspaceId, workspaceId),
          eq(everyplaceItems.version, input.version!),
          isNull(everyplaceItems.digest),
          checkPreference ? undefined : isNull(everyplaceItems.readPreference),
          checkPreference ? undefined : sql`NOT (${everyplaceItems.optIn} = 1 AND ${everyplaceItems.name} = ${readPreferenceName})`,
        ))
        .returning({ files: everyplaceItems.files, grantId: everyplaceItems.grantId, optIn: everyplaceItems.optIn }), { workspaceId, type: "item.updated", data: { kind: input.kind, from: input.version!, to: input.version! + 1 }, subject: `item:${input.id}`, label: input.name, at: now }, actor)
      if (!row) {
        const [current] = await db
          .select()
          .from(everyplaceItems)
          .where(and(eq(everyplaceItems.id, input.id), eq(everyplaceItems.workspaceId, workspaceId)))
        if (!current) throw new HTTPError({ status: 404, message: "No item with that id." })
        if (current.digest) throw new HTTPError({ status: 409, message: "Use the skill release editor to publish a change." })
        if (!checkPreference && (current.readPreference || (current.optIn && current.name === readPreferenceName))) {
          throw new HTTPError({ status: 409, message: "Refresh the verified reads in Connections before saving this preference." })
        }
        throw new HTTPError({
          status: 409,
          message: "Someone saved this item after you opened it.",
          data: { current: toItem(current) },
        })
      }
      saved = toItem({ ...row, id: input.id, kind: input.kind, name: input.name, body: input.body, source, version: input.version + 1, updatedAt: now })
    }
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: nameInUse(input) })
    throw error
  }
  return saved
}

type ItemRow = Pick<typeof everyplaceItems.$inferSelect, "id" | "kind" | "name" | "body" | "source" | "version" | "updatedAt" | "files" | "grantId" | "optIn">

function toItem(row: ItemRow): Item {
  const { id, kind, name, body, source, version, updatedAt } = row
  return { id, kind, name, body, source, version, updatedAt,
    ...(row.files && { files: row.files, managed: true }),
    ...(row.grantId && { shared: true }),
    ...(row.optIn && { optIn: true }),
  }
}

export async function deleteItem(db: Db, userId: string, workspaceId: string, itemId: string, by: Actor = OWNER) {
  const match = and(eq(everyplaceItems.id, itemId), eq(everyplaceItems.workspaceId, workspaceId))
  const [owned, found] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ kind: everyplaceItems.kind, name: everyplaceItems.name }).from(everyplaceItems).where(match),
  ] as const)
  if (!owned[0]) throw notFound()
  const item = found[0]
  if (!item) throw new HTTPError({ status: 404, message: "No item with that id." })
  const deleted = await withHistory(db, () => db.delete(everyplaceItems).where(match).returning({ id: everyplaceItems.id }),
    { workspaceId, type: "item.deleted", data: { kind: item.kind }, subject: `item:${itemId}`, label: item.name }, by)
  if (!deleted.length) throw new HTTPError({ status: 404, message: "No item with that id." })
  return { ok: true as const }
}

export async function setPrimary(db: Db, userId: string, workspaceId: string, machineId: string | null, previous: string | null, by: Actor = OWNER) {
  const current = everyplaceWorkspaces.primaryMachineId
  const subject = machineId ?? previous
  const { allowed, result: [updated] } = await withBatchGate(
    db,
    () => ownWorkspaceQuery(db, userId, workspaceId),
    d => withHistory(d, () => db.update(everyplaceWorkspaces)
      .set({ primaryMachineId: machineId })
      .where(and(
        eq(everyplaceWorkspaces.id, workspaceId),
        eq(everyplaceWorkspaces.userId, userId),
        previous === null ? isNull(current) : eq(current, previous),
        machineId === null ? undefined : exists(db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
          .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, machineId)))),
      ))
      .returning({ primaryMachineId: current }),
    subject && machineId !== previous
      ? { workspaceId, type: "machine.primary.changed", data: { primary: !!machineId }, subject: `machine:${subject}`, machineId: subject }
      : null, by),
  )
  if (!allowed) throw notFound()
  if (!updated) throw new HTTPError({ status: 409, message: "The computer list changed. Check the current primary and try again." })
  return updated
}

function checkedSelection(machine: Pick<Machine, "setup" | "accountSelection">, edit: InferOutput<typeof AccountEdit>) {
  const { setup, accountSelection: current } = machine
  let selection: InferOutput<typeof AccountSelection>
  if ("provider" in edit) {
    selection = { ...current }
    if (edit.choice === "auto") delete selection[edit.provider]
    else selection[edit.provider] = edit.choice
  } else {
    selection = edit
  }
  // An unchanged pin may have signed out since the last selection.
  if (selection.claude && selection.claude !== current?.claude && !setup?.claudeAccounts?.includes(selection.claude))
    throw new HTTPError({ status: 422, message: `No Claude account named ${selection.claude} is signed in on this computer.` })
  if (selection.codex && selection.codex !== current?.codex && !setup?.codexAccounts?.includes(selection.codex))
    throw new HTTPError({ status: 422, message: `No Codex account named ${selection.codex} is signed in on this computer.` })
  return selection
}

export async function updateMachine(db: Db, userId: string, workspaceId: string, machineId: string, edit: InferOutput<typeof MachineBody> | Pick<Machine, "icon">, owned = false, by: Actor = OWNER) {
  let changes: Partial<typeof everyplaceMachines.$inferInsert>
  let fields: string[]
  if ("accountSelection" in edit) {
    changes = {}
    fields = ["accountSelection"]
  } else if ("name" in edit && edit.icon === undefined) {
    changes = { name: edit.name }
    fields = ["name"]
  } else {
    changes = edit
    fields = Object.keys(changes)
  }
  const event = {
    workspaceId,
    type: "machine.updated" as const,
    data: { fields },
    subject: `machine:${machineId}`,
    machineId,
    label: "name" in edit ? edit.name : undefined,
  }
  const write = () => db.update(everyplaceMachines).set(changes)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId),
      "cua" in edit && edit.cua ? eq(everyplaceMachines.skillsOnly, false) : undefined))
    .returning({ id: everyplaceMachines.id })

  const machineQuery = () => db.select({ setup: everyplaceMachines.setup, accountSelection: everyplaceMachines.accountSelection })
    .from(everyplaceMachines)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId)))

  let updated: { id: string } | undefined
  if ("accountSelection" in edit) {
    const editSelection = edit.accountSelection
    ;[updated] = await withSelectBatch(
      db,
      async (historyQuery) => {
        if (owned) {
          const [machineRows, historyRows] = await batchQueries(db, [machineQuery, historyQuery] as const)
          const machine = machineRows[0]
          if (!machine) throw new HTTPError({ status: 404, message: "No computer with that id." })
          changes = { accountSelection: checkedSelection(machine, editSelection) }
          return historyRows
        }
        const [ownedRows, machineRows, historyRows] = await batchQueries(db, [
          () => ownWorkspaceQuery(db, userId, workspaceId),
          machineQuery,
          historyQuery,
        ] as const)
        if (!ownedRows[0]) throw notFound()
        const machine = machineRows[0]
        if (!machine) throw new HTTPError({ status: 404, message: "No computer with that id." })
        changes = { accountSelection: checkedSelection(machine, editSelection) }
        return historyRows
      },
      d => withHistory(d, write, event, by),
    )
  } else if (!owned) {
    ;[updated] = await withSelectBatch(
      db,
      async (historyQuery) => {
        const [ownedRows, historyRows] = await batchQueries(db, [
          () => ownWorkspaceQuery(db, userId, workspaceId),
          historyQuery,
        ] as const)
        if (!ownedRows[0]) throw notFound()
        return historyRows
      },
      d => withHistory(d, write, event, by),
    )
  } else {
    ;[updated] = await withHistory(db, write, event, by)
  }
  if (!updated) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return updated
}

/** A computer reports a pick made in its own terminal. The server keeps it, so the UI and the terminal agree. */
export async function setAccountSelection(db: Db, machine: DeviceMachine, edit: InferOutput<typeof AccountEdit>) {
  if (machine.skillsOnly) throw new HTTPError({ status: 403, message: "This computer syncs skills only." })
  const [row] = await db.select({ setup: everyplaceMachines.setup, accountSelection: everyplaceMachines.accountSelection }).from(everyplaceMachines).where(eq(everyplaceMachines.id, machine.id))
  if (!row) throw new HTTPError({ status: 404, message: "No computer with that id." })
  const accountSelection = checkedSelection(row, edit)
  await withHistory(db, () => db.update(everyplaceMachines).set({ accountSelection }).where(eq(everyplaceMachines.id, machine.id)),
    { workspaceId: machine.workspaceId, type: "machine.updated", data: { fields: ["accountSelection"] }, subject: `machine:${machine.id}`, machineId: machine.id }, `machine:${machine.id}`)
  return { accountSelection }
}

const resolveAuthWhere = (authorization: string | null | undefined | SQL) =>
  authorization && typeof authorization === "object" ? Promise.resolve(authorization) : machineWhere(authorization)

export async function setAccountSelectionFromToken(db: Db, authorization: string | null | undefined | SQL, edit: InferOutput<typeof AccountEdit>) {
  const [row] = await db.select({
    id: everyplaceMachines.id,
    workspaceId: everyplaceMachines.workspaceId,
    skillsOnly: everyplaceMachines.skillsOnly,
    setup: everyplaceMachines.setup,
    accountSelection: everyplaceMachines.accountSelection,
  }).from(everyplaceMachines).where(await resolveAuthWhere(authorization))
  if (!row) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  if (row.skillsOnly) throw new HTTPError({ status: 403, message: "This computer syncs skills only." })
  const accountSelection = checkedSelection(row, edit)
  await withHistory(db, () => db.update(everyplaceMachines).set({ accountSelection }).where(eq(everyplaceMachines.id, row.id)),
    { workspaceId: row.workspaceId, type: "machine.updated", data: { fields: ["accountSelection"] }, subject: `machine:${row.id}`, machineId: row.id }, `machine:${row.id}`)
  return { accountSelection }
}

/** A device token can narrow its own sync. Only the workspace owner can widen it. */
export async function restrictToSkills(db: Db, machineId: string) {
  const match = eq(everyplaceMachines.id, machineId)
  const [machine] = await db.select({ workspaceId: everyplaceMachines.workspaceId }).from(everyplaceMachines).where(match)
  await withHistory(db, () => db.update(everyplaceMachines).set({ skillsOnly: true }).where(and(match, eq(everyplaceMachines.skillsOnly, false))),
    machine ? { workspaceId: machine.workspaceId, type: "machine.updated", data: { fields: ["skillsOnly"] }, subject: `machine:${machineId}`, machineId } : null, `machine:${machineId}`)
  return { skillsOnly: true }
}

export async function restrictToSkillsFromToken(db: Db, authorization: string | null | undefined | SQL) {
  const [machine] = await db.select({
    id: everyplaceMachines.id,
    workspaceId: everyplaceMachines.workspaceId,
    skillsOnly: everyplaceMachines.skillsOnly,
  }).from(everyplaceMachines).where(await resolveAuthWhere(authorization))
  if (!machine) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  if (machine.skillsOnly) return { skillsOnly: true }
  await withHistory(db, () => db.update(everyplaceMachines).set({ skillsOnly: true }).where(and(eq(everyplaceMachines.id, machine.id), eq(everyplaceMachines.skillsOnly, false))),
    { workspaceId: machine.workspaceId, type: "machine.updated", data: { fields: ["skillsOnly"] }, subject: `machine:${machine.id}`, machineId: machine.id }, `machine:${machine.id}`)
  return { skillsOnly: true }
}

async function deleteMachineRow(
  db: Db,
  machine: { id: string; workspaceId: string; name: string; keyId: string },
  where: SQL | undefined,
  by: Actor,
) {
  const [deleted] = await withHistory(
    db,
    () => db.delete(everyplaceMachines).where(where).returning({ key: everyplaceMachines.keyId }),
    { workspaceId: machine.workspaceId, type: "machine.removed", data: {}, subject: `machine:${machine.id}`, label: machine.name, machineId: machine.id },
    by,
    () => db.delete(apikey).where(and(
      eq(apikey.id, machine.keyId),
      sql`NOT EXISTS (SELECT 1 FROM ${everyplaceMachines} WHERE ${everyplaceMachines.id} = ${machine.id})`,
    )),
  )
  return deleted
}

export async function removeMachine(db: Db, userId: string, workspaceId: string, machineId: string, by: Actor = OWNER) {
  const where = and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId))
  const [owned, found] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({
      id: everyplaceMachines.id,
      workspaceId: everyplaceMachines.workspaceId,
      name: everyplaceMachines.name,
      keyId: everyplaceMachines.keyId,
    }).from(everyplaceMachines).where(where),
  ] as const)
  if (!owned[0]) throw notFound()
  const machine = found[0]
  if (!machine || !await deleteMachineRow(db, machine, where, by))
    throw new HTTPError({ status: 404, message: "No computer with that id." })
  return { ok: true as const }
}

/** Deletes a computer and revokes its key. `keyId` holds the key id of a computer paired with the api-key plugin. */
export async function deleteMachine(db: Db, where: SQL | undefined, by: Actor = OWNER) {
  const [machine] = await db.select({
    id: everyplaceMachines.id,
    workspaceId: everyplaceMachines.workspaceId,
    name: everyplaceMachines.name,
    keyId: everyplaceMachines.keyId,
  }).from(everyplaceMachines).where(where)
  if (!machine) return
  return deleteMachineRow(db, machine, where, by)
}

export async function unpairMachineFromToken(db: Db, authorization: string | null | undefined | SQL) {
  const [machine] = await db.select({
    id: everyplaceMachines.id,
    workspaceId: everyplaceMachines.workspaceId,
    name: everyplaceMachines.name,
    keyId: everyplaceMachines.keyId,
  }).from(everyplaceMachines).where(await resolveAuthWhere(authorization))
  if (!machine) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  await deleteMachineRow(db, machine, eq(everyplaceMachines.id, machine.id), `machine:${machine.id}`)
  return { ok: true as const }
}

/** Mints the computer's key, owned by the workspace owner. The token is never shown again. */
async function registerMachine(db: Db, keys: MachineKeys, workspaceId: string, name: string, skillsOnly: boolean, now: number) {
  const [workspace] = await db.select({ name: everyplaceWorkspaces.name, userId: everyplaceWorkspaces.userId })
    .from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.id, workspaceId))
  const machineId = newId("mc_")
  const { id: keyId, key: token } = await keys.createApiKey({
    body: { userId: workspace!.userId, prefix: "lo_", metadata: { machineId, workspaceId } },
  })
  await withHistory(db, () => db.insert(everyplaceMachines).values({
    skillsOnly,
    id: machineId,
    workspaceId,
    name,
    keyId,
    lastSeen: now,
    createdAt: now,
  }), { workspaceId, type: "machine.paired", data: { skillsOnly }, subject: `machine:${machineId}`, label: name, machineId, at: now }, `machine:${machineId}`)
  return { token, machineId, skillsOnly, workspaceId, workspaceName: workspace!.name }
}

const deviceBinding = async (userCode: string) => sha256("device:" + normalizeCode(userCode))

/**
 * Remembers which workspace the computer showing `userCode` joins, once a person approved it. Better Auth keeps the
 * approval itself, so nothing here is a session for the CLI to hold.
 */
export async function bindDevice(db: Db, userId: string, workspaceId: string, userCode: string, skillsOnly = false, owned = false) {
  if (!owned) await ownWorkspace(db, userId, workspaceId)
  const codeHash = await deviceBinding(userCode)
  const now = Date.now()
  const expiresAt = now + PAIRING_TTL_MS
  await withHistory(db, () => db.insert(everyplacePairings).values({ codeHash, workspaceId, skillsOnly, expiresAt })
    .onConflictDoUpdate({ target: everyplacePairings.codeHash, set: { workspaceId, skillsOnly, expiresAt, usedAt: null } }),
    { workspaceId, type: "pairing.created", data: { skillsOnly } }, OWNER,
    () => db.delete(everyplacePairings).where(sql`rowid IN (SELECT rowid FROM (SELECT rowid FROM ${everyplacePairings} WHERE ${everyplacePairings.usedAt} IS NOT NULL LIMIT 100) UNION ALL SELECT rowid FROM (SELECT rowid FROM ${everyplacePairings} WHERE ${everyplacePairings.expiresAt} <= ${now} LIMIT 100) LIMIT 100)`))
}

/**
 * `everyplace pair` asks here with the device code Better Auth gave it. Waiting returns `{ pending: true }`; once a
 * person approved it, the computer gets its token, once. A denied or expired code is gone.
 */
export async function claimDevice(db: Db, keys: MachineKeys, deviceCode: string, name: string, restrict = false) {
  const now = Date.now()
  const [request] = await db.select().from(deviceRequests).where(eq(deviceRequests.deviceCode, deviceCode))
  if (!request) throw new HTTPError({ status: 400, message: "That pairing request is unknown. Run everyplace pair again." })
  if (request.expiresAt.getTime() <= now) {
    await db.delete(deviceRequests).where(eq(deviceRequests.id, request.id))
    throw new HTTPError({ status: 410, message: "Nobody approved this computer in time. Run everyplace pair again." })
  }
  if (request.status === "denied") {
    await db.delete(deviceRequests).where(eq(deviceRequests.id, request.id))
    throw new HTTPError({ status: 403, message: "This computer was not approved." })
  }
  if (request.status !== "approved") return { pending: true as const }
  const [pairing] = await db
    .update(everyplacePairings)
    .set({ usedAt: now })
    .where(and(eq(everyplacePairings.codeHash, await deviceBinding(request.userCode)), isNull(everyplacePairings.usedAt), gt(everyplacePairings.expiresAt, now)))
    .returning()
  // The approval and the workspace choice are two writes, so an approved request may not have its workspace yet.
  if (!pairing) return { pending: true as const }
  await db.delete(deviceRequests).where(eq(deviceRequests.id, request.id))
  return registerMachine(db, keys, pairing.workspaceId, name, pairing.skillsOnly || restrict, now)
}

const deviceMachineColumns = {
  id: everyplaceMachines.id,
  workspaceId: everyplaceMachines.workspaceId,
  skillsOnly: everyplaceMachines.skillsOnly,
  discoveryId: everyplaceMachines.discoveryId,
  doctor: everyplaceMachines.doctor,
  accountSelection: everyplaceMachines.accountSelection,
}
export type DeviceMachine = Pick<typeof everyplaceMachines.$inferSelect, keyof typeof deviceMachineColumns>

/** Reads `Authorization: Bearer lo_...`. A removed computer gets 401 and must pair again. */
export async function machineFromToken(db: Db, authorization: string | null | undefined): Promise<DeviceMachine> {
  const [machine] = await db.select(deviceMachineColumns).from(everyplaceMachines)
    .where(await machineWhere(authorization))
  if (!machine) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  return machine
}

export async function teleproxyPrimary(db: Db, authorization: string | null | SQL, users: string) {
  const where = authorization && typeof authorization === "object" ? authorization : await machineWhere(authorization)
  const [row] = await db.select({
    machineId: everyplaceMachines.id,
    skillsOnly: everyplaceMachines.skillsOnly,
    claudeFallback: everyplaceMachines.claudeFallback,
    claudeFallbackRevision: everyplaceMachines.claudeFallbackRevision,
    workspaceId: everyplaceMachines.workspaceId,
    allowDeviceEdits: everyplaceMachines.claudeFallbackDeviceEdits,
    userId: everyplaceWorkspaces.userId,
    primaryMachineId: everyplaceWorkspaces.primaryMachineId,
  }).from(everyplaceMachines)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
    .where(where)
  if (!row) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  if (!canUseTeleproxy(row.userId, users))
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled for this profile." })
  if (row.primaryMachineId !== row.machineId)
    throw new HTTPError({ status: 403, message: "Run this command on the primary server selected in Teleproxy." })
  return row
}

export async function teleproxyServer(db: Db, authorization: string | null, users: string) {
  const row = await teleproxyPrimary(db, authorization, users)
  return { machineId: row.machineId, ...(!row.skillsOnly && row.claudeFallback && { claudeFallback: row.claudeFallback }) }
}

/** The account-wide session switch: every profile of the user gets the same value, so every paired computer follows it. */
export async function setShareSessions(db: Db, userId: string, enabled: boolean, by: Actor = OWNER) {
  const changed = await db.update(everyplaceWorkspaces).set({ shareSessions: enabled })
    .where(and(eq(everyplaceWorkspaces.userId, userId), ne(everyplaceWorkspaces.shareSessions, enabled)))
    .returning({ id: everyplaceWorkspaces.id })
  await recordHistoryBatch(db, changed.map(({ id }) => ({ input: { workspaceId: id, type: "access.sessions.changed", data: { enabled } }, actor: by })))
  return { enabled }
}

/** `everyplace link on|off`: the computer token stands for its owner. */
export async function deviceShareSessions(db: Db, authorization: string | null | undefined, enabled?: boolean) {
  const [row] = await db.select({ machineId: everyplaceMachines.id, userId: everyplaceWorkspaces.userId, skillsOnly: everyplaceMachines.skillsOnly, enabled: everyplaceWorkspaces.shareSessions }).from(everyplaceMachines)
    .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
    .where(await machineWhere(authorization))
  if (!row) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  if (enabled !== undefined && row.skillsOnly) throw new HTTPError({ status: 403, message: "This computer syncs skills only." })
  return enabled === undefined ? { enabled: row.enabled } : setShareSessions(db, row.userId, enabled, `machine:${row.machineId}`)
}

/** One outstanding read-only check per computer. A new request supersedes any previous one. */
export async function requestDoctor(db: Db, userId: string, workspaceId: string, machineId?: string, owned = false, by: Actor = OWNER) {
  const doctor = { id: newId("dc_"), requestedAt: Date.now() }
  const event = { workspaceId, type: "machine.doctor.requested", data: {}, subject: machineId && `machine:${machineId}`, machineId } as const
  if (owned) {
    const queued = await withHistory(db, () => db.update(everyplaceMachines).set({ doctor })
      .where(and(eq(everyplaceMachines.workspaceId, workspaceId), machineId ? eq(everyplaceMachines.id, machineId) : undefined))
      .returning({ id: everyplaceMachines.id }),
    event, by)
    if (machineId && !queued.length) throw notFound()
    return { ...doctor, computers: queued.length }
  }
  const { allowed, result: queued } = await withBatchGate(
    db,
    () => ownWorkspaceQuery(db, userId, workspaceId),
    d => withHistory(d, () => db.update(everyplaceMachines).set({ doctor })
      .where(and(
        exists(ownWorkspaceQuery(db, userId, workspaceId)),
        eq(everyplaceMachines.workspaceId, workspaceId),
        machineId ? eq(everyplaceMachines.id, machineId) : undefined,
      ))
      .returning({ id: everyplaceMachines.id }),
    event, by),
  )
  if (!allowed || (machineId && !queued.length)) throw notFound()
  return { ...doctor, computers: queued.length }
}

export function cuaTargets(workspaceId: string | typeof everyplaceWorkspaces.id) {
  return and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.skillsOnly, false), isNotNull(everyplaceMachines.cua))
}

// Only the enable bit rides on sync. Read current preferences when the agent lists computers.
export async function cuaMachines(db: Db, machine: DeviceMachine) {
  if (machine.skillsOnly) return []
  const rows = await db.select({
    id: everyplaceMachines.id, name: everyplaceMachines.name, lastSeen: everyplaceMachines.lastSeen, settings: everyplaceMachines.cua,
  }).from(everyplaceMachines).where(cuaTargets(machine.workspaceId)).orderBy(asc(everyplaceMachines.id))
  return rows.map(({ id, name, lastSeen, settings }) => ({
    id, name, online: Date.now() - lastSeen < 120_000, cua: settings,
  }))
}

const primaryMachine = alias(everyplaceMachines, "primary_machine")

type SyncState = {
  revision: number
  importProfile: string
  skillsOnly: boolean
  shareSessions: boolean
  modelRules?: typeof everyplaceWorkspaces.$inferSelect.modelRules
  primaryId?: string | null
  primaryClaudeFallback?: typeof everyplaceMachines.$inferSelect.claudeFallback
}

/**
 * One poll: records what the computer applied and how it is doing, then returns every item when the
 * workspace moved past `since`. A computer sends `since: -1` on start and after a lost connection.
 */
export async function deviceSync(db: Db, machine: DeviceMachine, report: DeviceReport) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await readDeviceSync(db, machine, report)
    if (response) return response
  }
  throw new HTTPError({ status: 503, message: "The profile changed during sync. Try again." })
}

function machineSyncSet(report: DeviceReport, revision: number | SQL<number>, now: number) {
  return {
    lastSeen: now,
    skillFiles: report.skillFiles ?? false,
    skillTargets: report.skillTargets ?? false,
    connectionTargets: report.connectionTargets ?? false,
    revision: typeof revision === "number" ? Math.min(report.applied, revision) : revision,
    conflict: report.conflict,
    diskFree: report.diskFree ?? null,
    memoryFree: report.memoryFree ?? null,
    load: report.load ?? null,
    jobs: JSON.stringify(report.jobs ?? []),
    // A poll without them means nothing changed since the last report.
    ...(report.modelReport && { modelReport: report.modelReport }),
    ...(report.agentFiles && { agentFiles: report.agentFiles }),
    setup: report.setup ? { ...report.setup, memoryPressure: report.memoryPressure, runs: report.runs } : null,
  }
}

const deviceSyncBaseColumns = {
  id: everyplaceMachines.id,
  workspaceId: everyplaceMachines.workspaceId,
  skillsOnly: everyplaceMachines.skillsOnly,
  discoveryId: everyplaceMachines.discoveryId,
  accountSelection: everyplaceMachines.accountSelection,
}

type SyncMachine = Omit<DeviceMachine, "doctor"> & {
  doctor?: DeviceMachine["doctor"]
  pendingDoctorId?: string | null
}

function buildSyncResponse(
  machine: SyncMachine,
  workspace: SyncState,
  report: DeviceReport,
  items: ReturnType<typeof formatDeviceItems> | null,
  recorded: { hooks: number; cua?: unknown },
  completingDoctor: boolean,
) {
  const { revision, skillsOnly } = workspace
  const response = {
    revision, items, ...(recorded.hooks && { hooks: true }), ...(!workspace.shareSessions && { shareSessions: false }), ...(skillsOnly && { skillsOnly }),
    ...(Boolean(recorded.cua) && { cua: true }),
    ...(machine.discoveryId && { discoveryId: machine.discoveryId }),
    ...(report.modelSettings && { modelRules: skillsOnly ? {} : deviceRules(workspace.modelRules ?? [], machine.id) }),
    // Every full computer with a Claude pool follows the rule kept on the primary. Without a primary there is nothing to follow.
    ...(report.claudeFallback && !skillsOnly && workspace.primaryId && { claudeFallback: workspace.primaryClaudeFallback ?? null }),
    // Each computer follows its own pick, even without Teleproxy, so a fixed account never waits on the primary.
    ...(report.accountSelection && !skillsOnly && { accountSelection: machine.accountSelection ?? {} }),
  }
  const doctorId = completingDoctor
    ? null
    : machine.pendingDoctorId !== undefined
      ? machine.pendingDoctorId
      : (machine.doctor && !machine.doctor.result ? machine.doctor.id : null)
  if (!doctorId) return response
  return { ...response, doctorId }
}

const cuaMachine = alias(everyplaceMachines, "cua_machine")

function cuaForRowSql(db: Db) {
  return sql<number>`CASE WHEN ${everyplaceMachines.skillsOnly} THEN 0 ELSE (${exists(
    db.select({ id: cuaMachine.id }).from(cuaMachine)
      .where(and(eq(cuaMachine.workspaceId, everyplaceMachines.workspaceId), eq(cuaMachine.skillsOnly, false), isNotNull(cuaMachine.cua))),
  )}) END`.as("cua")
}

export async function deviceSyncFromToken(db: Db, authorization: string | null | undefined, report: DeviceReport) {
  const machine = await machineWhere(authorization)
  const selectInitial = () => {
    const base = db.select({
      ...deviceSyncBaseColumns,
      ...(report.doctor
        ? { doctor: everyplaceMachines.doctor }
        : {
            pendingDoctorId: sql<string | null>`CASE WHEN json_extract(${everyplaceMachines.doctor}, '$.result') IS NULL THEN json_extract(${everyplaceMachines.doctor}, '$.id') END`.as("pending_doctor_id"),
          }),
      revision: everyplaceWorkspaces.revision,
      importProfile: everyplaceWorkspaces.importProfile,
      shareSessions: everyplaceWorkspaces.shareSessions,
      ...(report.modelSettings && { modelRules: everyplaceWorkspaces.modelRules }),
      ...(report.claudeFallback && {
        primaryId: sql<string | null>`${primaryMachine.id}`.as("primary_id"),
        primaryClaudeFallback: primaryMachine.claudeFallback,
      }),
    }).from(everyplaceMachines)
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId))
    return (report.claudeFallback
      ? base.leftJoin(primaryMachine, and(eq(primaryMachine.id, everyplaceWorkspaces.primaryMachineId), eq(primaryMachine.skillsOnly, false)))
      : base).where(machine)
  }

  let initial: Awaited<ReturnType<typeof selectInitial>>[number] | undefined
  let usePreloaded = true
  if (report.since >= 0 && !report.doctor) {
    const now = Date.now()
    const sameRevision = exists(db.select({ id: everyplaceWorkspaces.id }).from(everyplaceWorkspaces)
      .where(and(eq(everyplaceWorkspaces.id, everyplaceMachines.workspaceId), eq(everyplaceWorkspaces.revision, report.since))))
    const cuaForRow = cuaForRowSql(db)
    const [[loaded], [recorded]] = await batchQueries(db, [
      selectInitial,
      () => db.update(everyplaceMachines)
        .set(machineSyncSet(report, report.since, now))
        .where(and(machine, sameRevision))
        .returning({
          id: everyplaceMachines.id,
          hooks: waitingDeliveriesForRow(db, now),
          ...(report.cua && { cua: cuaForRow }),
        }),
    ] as const)
    if (!loaded) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
    if (recorded && loaded.revision === report.since) {
      return buildSyncResponse(loaded, loaded, report, null, recorded, false)
    }
    initial = loaded
  } else if (report.since < 0 && !report.doctor) {
    const now = Date.now()
    const cuaForRow = cuaForRowSql(db)
    const workspaceRevision = sql<number>`(SELECT ${everyplaceWorkspaces.revision} FROM ${everyplaceWorkspaces} WHERE ${everyplaceWorkspaces.id} = ${everyplaceMachines.workspaceId})`
    const [[loaded], rows, exclusions, inventoryRows, [recorded]] = await batchQueries(db, [
      selectInitial,
      () => db.select(syncItemColumns)
        .from(everyplaceMachines)
        .innerJoin(
          everyplaceItems,
          and(
            eq(everyplaceItems.workspaceId, everyplaceMachines.workspaceId),
            or(eq(everyplaceMachines.skillsOnly, false), eq(everyplaceItems.kind, "skill")),
          ),
        )
        .where(machine)
        .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name)),
      () => db.select(targetColumns)
        .from(everyplaceMachines)
        .innerJoin(skillExclusions, eq(skillExclusions.machineId, everyplaceMachines.id))
        .where(machine),
      () => db.select({ apps: connectionInventory.apps })
        .from(everyplaceMachines)
        .innerJoin(
          connectionInventory,
          and(
            eq(connectionInventory.workspaceId, everyplaceMachines.workspaceId),
            eq(everyplaceMachines.skillsOnly, false),
            exists(
              db.select({ id: everyplaceItems.id }).from(everyplaceItems)
                .where(and(
                  eq(everyplaceItems.workspaceId, everyplaceMachines.workspaceId),
                  eq(everyplaceItems.kind, "instruction"),
                  eq(everyplaceItems.name, readPreferenceName),
                )),
            ),
          ),
        )
        .where(machine),
      () => db.update(everyplaceMachines)
        .set(machineSyncSet(report, sql<number>`min(${report.applied}, ${workspaceRevision})`, now))
        .where(machine)
        .returning({
          id: everyplaceMachines.id,
          hooks: waitingDeliveriesForRow(db, now),
          ...(report.cua && { cua: cuaForRow }),
          workspaceRevision: sql<number>`${workspaceRevision}`.mapWith(Number).as("workspace_revision"),
          skillsOnly: everyplaceMachines.skillsOnly,
        }),
    ] as const)
    if (!loaded) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
    if (recorded && recorded.workspaceRevision === loaded.revision && recorded.skillsOnly === loaded.skillsOnly) {
      const filteredRows = loaded.skillsOnly ? rows.filter(row => row.kind === "skill") : rows
      const active = !loaded.skillsOnly && filteredRows.some(row => row.readPreference?.machineId === loaded.id)
        ? verifiedReads(inventoryRows[0]?.apps ?? [], filteredRows)
        : []
      const items = formatDeviceItems(filteredRows, exclusions, active, loaded.id, loaded.importProfile, report)
      return buildSyncResponse(loaded, loaded, report, items, recorded, false)
    }
    initial = loaded
    usePreloaded = false
  } else {
    ;[initial] = await selectInitial()
    if (!initial) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await readDeviceSync(db, initial, report, attempt === 0 && usePreloaded ? initial : undefined)
    if (response) return response
  }
  throw new HTTPError({ status: 503, message: "The profile changed during sync. Try again." })
}

type SyncRow = Awaited<ReturnType<typeof itemRows>>[number]

function mergeHeldRows(
  changedRows: SyncRow[],
  metaRows: Awaited<ReturnType<typeof itemTargetRows>>,
  pref?: SyncRow,
) {
  const changedById = new Map(changedRows.map(row => [row.id, row]))
  const unchanged = new Set<string>()
  const rows = metaRows.map((meta): SyncRow => {
    if (pref && pref.id === meta.id) return pref
    const changed = changedById.get(meta.id)
    if (changed) return changed
    unchanged.add(meta.id)
    return { ...meta, body: "", files: null, grantId: null, readPreference: null, source: "", version: 0, updatedAt: 0 }
  })
  return { rows, unchanged }
}

async function readDeviceSync(db: Db, machine: SyncMachine, report: DeviceReport, preloaded?: SyncState) {
  const workspace: SyncState | undefined = preloaded ?? (await (() => {
    const base = db.select({
      revision: everyplaceWorkspaces.revision,
      importProfile: everyplaceWorkspaces.importProfile,
      skillsOnly: everyplaceMachines.skillsOnly,
      shareSessions: everyplaceWorkspaces.shareSessions,
      ...(report.modelSettings && { modelRules: everyplaceWorkspaces.modelRules }),
      ...(report.claudeFallback && { primaryId: primaryMachine.id, primaryClaudeFallback: primaryMachine.claudeFallback }),
    }).from(everyplaceWorkspaces)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.workspaceId, everyplaceWorkspaces.id))
    return (report.claudeFallback
      ? base.leftJoin(primaryMachine, and(eq(primaryMachine.id, everyplaceWorkspaces.primaryMachineId), eq(primaryMachine.skillsOnly, false)))
      : base).where(eq(everyplaceMachines.id, machine.id))
  })())[0]
  if (!workspace) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  const { revision, skillsOnly } = workspace
  // A computer that keeps its last list gets only the skills written since, as long as it can store their files.
  const held = report.holdsItems && report.skillFiles && report.since >= 0 && report.since < revision ? report.since : undefined
  const sameRevision = exists(db.select({ id: everyplaceWorkspaces.id }).from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, machine.workspaceId), eq(everyplaceWorkspaces.revision, revision))))
  const now = Date.now()
  const check = machine.doctor
  const completingDoctor = check && !check.result && report.doctor?.id === check.id
    ? {
        expected: JSON.stringify(check),
        next: JSON.stringify({
          ...check,
          result: {
            completedAt: now,
            changed: report.doctor.changed,
            mcp: report.doctorMcp,
            files: report.doctorFiles,
            disk: skillsOnly ? undefined : report.doctorDisk,
          },
        }),
      }
    : null
  const updateQuery = () => db
    .update(everyplaceMachines)
    .set({
      ...machineSyncSet(report, revision, now),
      // Match both the authenticated machine and its pending request, even if another run started during this poll.
      ...(completingDoctor && {
        doctor: sql`CASE WHEN ${everyplaceMachines.doctor} = ${completingDoctor.expected} THEN ${completingDoctor.next} ELSE ${everyplaceMachines.doctor} END`,
      }),
    })
    .where(and(eq(everyplaceMachines.id, machine.id), eq(everyplaceMachines.workspaceId, machine.workspaceId), sameRevision))
    .returning({
      id: everyplaceMachines.id,
      hooks: sql<number>`${waitingDeliveries(db, { ...machine, skillsOnly }, now)}`.mapWith(Number).as("hooks"),
      ...(report.cua && !skillsOnly && {
        cua: sql<number>`${exists(db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(cuaTargets(machine.workspaceId)))}`.mapWith(Number).as("cua"),
      }),
      workspaceRevision: sql<number>`(SELECT ${everyplaceWorkspaces.revision} FROM ${everyplaceWorkspaces} WHERE ${everyplaceWorkspaces.id} = ${machine.workspaceId})`.mapWith(Number).as("workspace_revision"),
    })

  if (report.since === revision) {
    const [recorded] = await updateQuery()
    if (!recorded || recorded.workspaceRevision !== revision) return
    return buildSyncResponse(machine, workspace, report, null, recorded, Boolean(completingDoctor))
  }

  if (held === undefined) {
    if (skillsOnly) {
      const [rows, exclusions, [recorded]] = await batchQueries(db, [
        () => itemRows(db, machine.workspaceId, true),
        () => db.select(targetColumns).from(skillExclusions).where(eq(skillExclusions.machineId, machine.id)),
        updateQuery,
      ] as const)
      if (!recorded || recorded.workspaceRevision !== revision) return
      const items = formatDeviceItems(rows, exclusions, [], machine.id, workspace.importProfile, report)
      return buildSyncResponse(machine, workspace, report, items, recorded, Boolean(completingDoctor))
    }
    const [rows, exclusions, inventoryRows, [recorded]] = await batchQueries(db, [
      () => itemRows(db, machine.workspaceId, false),
      () => db.select(targetColumns).from(skillExclusions).where(eq(skillExclusions.machineId, machine.id)),
      () => workspaceInventoryForSyncQuery(db, machine.workspaceId),
      updateQuery,
    ] as const)
    if (!recorded || recorded.workspaceRevision !== revision) return
    const active = rows.some(row => row.readPreference?.machineId === machine.id)
      ? verifiedReads(inventoryRows[0]?.apps ?? [], rows)
      : []
    const items = formatDeviceItems(rows, exclusions, active, machine.id, workspace.importProfile, report)
    return buildSyncResponse(machine, workspace, report, items, recorded, Boolean(completingDoctor))
  }

  if (skillsOnly) {
    const [changedRows, metaRows, exclusions, [recorded]] = await batchQueries(db, [
      () => itemRowsSince(db, machine.workspaceId, true, held),
      () => itemTargetRows(db, machine.workspaceId, true),
      () => db.select(targetColumns).from(skillExclusions).where(eq(skillExclusions.machineId, machine.id)),
      updateQuery,
    ] as const)
    if (!recorded || recorded.workspaceRevision !== revision) return
    const { rows, unchanged } = mergeHeldRows(changedRows, metaRows)
    const items = formatDeviceItems(rows, exclusions, [], machine.id, workspace.importProfile, report, unchanged)
    return buildSyncResponse(machine, workspace, report, items, recorded, Boolean(completingDoctor))
  }

  const [changedRows, metaRows, prefRows, exclusions, inventoryRows, [recorded]] = await batchQueries(db, [
    () => itemRowsSince(db, machine.workspaceId, false, held),
    () => itemTargetRows(db, machine.workspaceId, false),
    () => itemReadPreferenceRow(db, machine.workspaceId),
    () => db.select(targetColumns).from(skillExclusions).where(eq(skillExclusions.machineId, machine.id)),
    () => workspaceInventoryWithConnectionsQuery(db, machine.workspaceId, machine.id),
    updateQuery,
  ] as const)
  if (!recorded || recorded.workspaceRevision !== revision) return
  const pref = prefRows[0]
  const active = pref?.readPreference?.machineId === machine.id
    ? verifiedReads(inventoryRows[0]?.apps ?? [], inventoryRows[0]?.connections ?? [])
    : []
  const { rows, unchanged } = mergeHeldRows(changedRows, metaRows, pref)
  const items = formatDeviceItems(rows, exclusions, active, machine.id, workspace.importProfile, report, unchanged)
  return buildSyncResponse(machine, workspace, report, items, recorded, Boolean(completingDoctor))
}

function formatDeviceItems(
  rows: SyncRow[],
  exclusions: Target[],
  active: ReturnType<typeof verifiedReads>,
  machineId: string,
  profile: string,
  { skillTargets, connectionTargets, skillFiles }: DeviceReport,
  unchanged: ReadonlySet<string> = new Set(),
) {
  const byItem = Map.groupBy(exclusions, e => e.itemId)
  const items = rows.flatMap((row): Array<Item & { disabledAgents?: string[] }> => {
    const item = toItem(row)
    if (item.optIn && item.kind === "instruction" && item.name === readPreferenceName) {
      const selection = row.readPreference
      if (selection?.machineId !== machineId) return []
      const apps = active.filter(app => selection.apps.some(saved => saved.slug === app.slug && saved.itemId === app.itemId && saved.readVersion === app.readVersion))
      const body = readPreference(apps, profile, machineId)
      if (!body) return []
      item.body = body
    }
    if (item.kind !== "skill" && item.kind !== "connection" && item.kind !== "instruction") return [item]
    if (item.files && !skillFiles && Object.keys(item.files).length) return []
    const disabledAgents = excludedAgents(row, byItem)
    if (!disabledAgents.length) return [item]
    // Global instruction files are the only place that reads these; a client without them writes none.
    if (item.kind === "instruction") {
      if (item.optIn && disabledAgents.length === agentIds.length) return []
      return [{ ...item, disabledAgents }]
    }
    // A downgraded client reaches both agents with every skill and connection. Withhold restricted ones until it upgrades.
    if (!(item.kind === "skill" ? skillTargets : connectionTargets)) return []
    if ((item.kind === "connection" || item.optIn) && disabledAgents.length === skillAgents.length) return []
    return [{ ...item, disabledAgents }]
  })
  // The computer fills a held skill from its copy, so the answer keeps the type of a full item.
  return items.map(item => unchanged.has(item.id) ? { id: item.id, held: true, ...(item.disabledAgents && { disabledAgents: item.disabledAgents }) } as unknown as (typeof items)[number] : item)
}

export async function setDiscovery(db: Db, userId: string, workspaceId: string, machineId: string, enabled: boolean, by: Actor = OWNER) {
  const [updated] = await withSelectBatch(
    db,
    async (historyQuery) => {
      const [ownedRows, historyRows] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        historyQuery,
      ] as const)
      if (!ownedRows[0]) throw notFound()
      return historyRows
    },
    d => withHistory(d, () => db.update(everyplaceMachines)
      .set({ discoveryId: enabled ? newId("ts_") : null, tailscale: null })
      .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId)))
      .returning({ id: everyplaceMachines.id }),
    { workspaceId, type: "machine.updated", data: { fields: [enabled ? "Tailscale discovery on" : "Tailscale discovery off"] }, subject: `machine:${machineId}`, machineId }, by),
  )
  if (!updated) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return updated
}

// A late poll must not restore a list after disconnect, even if discovery has since been re-enabled.
export async function reportTailscale(db: Db, machineId: string, report: InferOutput<typeof TailscaleBody>) {
  const [updated] = await db.update(everyplaceMachines)
    .set({ tailscale: { checkedAt: Date.now(), peers: report.peers } })
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.discoveryId, report.discoveryId)))
    .returning({ id: everyplaceMachines.id })
  return { shared: !!updated }
}

const BUNDLE_TICKET_MS = 120_000

async function bundleTicketKey(secret: string, usage: KeyUsage) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage])
}

const bundleTicketMessage = (source: string, target: string, revision: string, expires: number) =>
  new TextEncoder().encode(["bundle-ticket", source, target, revision, expires].join(":"))

/** Signs a short-lived ticket that lets the receiving computer prove itself to the source computer. */
export async function issueBundleTicket(db: Db, target: Pick<DeviceMachine, "id" | "workspaceId">, request: InferOutput<typeof BundleTicket>, secret: string) {
  const { source, revision } = request
  const [peer] = await db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
    .where(and(eq(everyplaceMachines.id, source), eq(everyplaceMachines.workspaceId, target.workspaceId)))
  if (!peer || source === target.id) throw new HTTPError({ status: 404, message: "No computer with that id." })
  const expires = Date.now() + BUNDLE_TICKET_MS
  const proof = await crypto.subtle.sign("HMAC", await bundleTicketKey(secret, "sign"), bundleTicketMessage(source, target.id, revision, expires))
  return { machineId: target.id, revision, expires, proof: Buffer.from(proof).toString("hex") }
}

export async function verifyBundlePeer(db: Db, source: Pick<DeviceMachine, "id" | "workspaceId">, request: InferOutput<typeof BundlePeer>, secret: string) {
  const { machineId, expires, revision, proof } = request
  const [peer] = await db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, source.workspaceId)))
  const now = Date.now()
  if (peer && expires > now && expires <= now + BUNDLE_TICKET_MS && machineId !== source.id
    && await crypto.subtle.verify("HMAC", await bundleTicketKey(secret, "verify"), Buffer.from(proof, "hex"), bundleTicketMessage(source.id, machineId, revision, expires)))
    return { machineId, source: source.id }
  throw new HTTPError({ status: 403, message: "The receiving computer could not be verified." })
}
