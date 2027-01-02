import { createHash } from "node:crypto"
import { and, desc, eq, gte, inArray, lt, lte, notInArray, sql, type SQL } from "drizzle-orm"
import { unionAll } from "drizzle-orm/sqlite-core"
import { HTTPError } from "h3"
import * as v from "valibot"
import { history, historyUsage } from "../databases/default/history.ts"
import { everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { HISTORY_QUOTA, historyAreas, historyTypes, readHistory, type HistoryData, type HistoryArea, type HistoryDefinition, type HistoryEntry, type HistoryType, type StoredHistory } from "../../shared/history/types.ts"
import { batchQueries, etagMatches, ownWorkspaceQuery, type Db } from "./everyplace.ts"

export { HISTORY_QUOTA }
export const HISTORY_CACHE_CONTROL = "private, no-cache"

/** Who did it: the workspace owner, an agent by its client, a paired computer, or Everyplace itself. */
export type Actor = "owner" | `agent:${string}` | `machine:${string}` | "system"
export const OWNER: Actor = "owner"

/** An agent by the MCP client it connected with, or by its harness. */
export const agentActor = (client?: string, agent?: { harness?: string }): Actor => `agent:${client ?? agent?.harness ?? "unknown"}`

/** The ViteHub Console's CLI is the owner. Its MCP and agent calls are agents. */
export function operationActor(app: { surface?: string; actor?: { id: string; label?: string } }): Actor {
  if (app.actor) return `agent:${app.actor.label ?? app.actor.id}`
  return app.surface === "mcp" ? "agent:console" : OWNER
}

export interface HistoryInput<T extends HistoryType = HistoryType> {
  workspaceId: string
  type: T
  data: HistoryData<T>
  /** What the event is about, as `item:<id>`, `machine:<id>` or `account:<id>`. */
  subject?: string | null
  /** The subject's name at the time, kept after it is renamed or removed. */
  label?: string | null
  machineId?: string | null
  at?: number
}

const MERGE_WINDOW = 10 * 60_000
// Row headers and the three index entries: on SQLite, 20,000 rows with 143 bytes of text took 460 bytes each.
const ROW_OVERHEAD = 320

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

const TIME_CHARS = 10

function idTime(at: number) {
  let time = ""
  for (let rest = at, i = 0; i < TIME_CHARS; i++, rest = Math.floor(rest / 32)) time = CROCKFORD[rest % 32] + time
  return time
}

/** A ULID: 10 characters of time, then 16 random ones, or 16 derived from `seed` for an id that repeats. */
export async function historyId(at: number, seed?: string) {
  const time = idTime(at)
  const bytes = seed
    ? new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)))
    : crypto.getRandomValues(new Uint8Array(16))
  let random = ""
  for (let i = 0; i < 16; i++) random += CROCKFORD[bytes[i]! % 32]
  return time + random
}

function rowBytes(row: { id: string; type: string; actor: string; subject?: string | null; label?: string | null; machineId?: string | null; data: unknown }) {
  const text = [row.id, row.type, row.actor, row.subject, row.label, row.machineId, JSON.stringify(row.data)].join("")
  return new TextEncoder().encode(text).length + ROW_OVERHEAD
}

const usageQuery = (db: Db, workspaceId: string) =>
  db.select({ bytes: historyUsage.bytes, rows: historyUsage.rows }).from(historyUsage).where(eq(historyUsage.workspaceId, workspaceId))

const usageChange = (db: Db, values: SQL) => db.run(sql`INSERT INTO ${historyUsage} (workspace_id, bytes, rows)
  ${values} ON CONFLICT (workspace_id) DO UPDATE SET bytes = bytes + excluded.bytes, rows = rows + excluded.rows`)

function unmergedStatements(db: Db, input: HistoryInput, definition: HistoryDefinition, data: Record<string, unknown>, actor: Actor, at: number, id: string, guarded: boolean) {
  const { workspaceId, type, subject = null, label = null, machineId = null } = input
  const guard = guarded ? sql`changes() > 0` : sql`1`
  const bytes = rowBytes({ id, type, actor, subject, label, machineId, data })
  // Earlier inserts in this batch may have crossed the quota. Ignored duplicates leave usage unchanged.
  const quota = definition.volume
    ? sql`AND NOT EXISTS (SELECT 1 FROM ${historyUsage} WHERE workspace_id = ${workspaceId} AND bytes >= ${HISTORY_QUOTA})`
    : sql``
  const insert = sql`INSERT OR IGNORE INTO ${history} (id, workspace_id, at, type, v, subject, label, actor, machine_id, data, bytes)
    SELECT ${id}, ${workspaceId}, ${at}, ${type}, ${definition.v}, ${subject}, ${label}, ${actor}, ${machineId}, ${JSON.stringify(data)}, ${bytes}
    WHERE ${guard} ${quota}`
  return [
    () => db.run(insert),
    () => usageChange(db, sql`SELECT ${workspaceId}, ${bytes}, 1 WHERE changes() > 0`),
  ] as const
}

// The item batch counts successful inserts together at the end of each chunk.
export function guardedItemHistoryInsert(db: Db, input: HistoryInput<"item.created" | "item.updated">, actor: Actor, at: number, id: string) {
  const definition: HistoryDefinition = historyTypes[input.type]
  const data = v.parse(definition.schema, input.data) as Record<string, unknown>
  return unmergedStatements(db, input, definition, data, actor, at, id, true)[0]
}

/**
 * The statements that record `input`. With `guarded`, they only take effect when the statement run just before them
 * in the same batch changed a row, so a write that matched nothing leaves no event. `seed` makes the id repeat, and a
 * second record with the same seed is ignored.
 */
async function historyStatements(db: Db, input: HistoryInput, actor: Actor, guarded: boolean, seed?: string) {
  const definition: HistoryDefinition = historyTypes[input.type]
  const data = v.parse(definition.schema, input.data) as Record<string, unknown>
  const at = input.at ?? Date.now()
  const { workspaceId, type, subject = null, label = null, machineId = null } = input
  const [previous, usage] = await Promise.all([
    !seed && definition.merge && subject
      ? db.select({ id: history.id, actor: history.actor, v: history.v, data: history.data, bytes: history.bytes }).from(history)
          .where(and(eq(history.workspaceId, workspaceId), sql`unlikely(${eq(history.subject, subject)})`, eq(history.type, type),
            lte(history.at, at), gte(history.at, at - MERGE_WINDOW),
            at - MERGE_WINDOW >= 0 && at - MERGE_WINDOW < 32 ** TIME_CHARS ? sql`likely(${gte(history.id, idTime(at - MERGE_WINDOW))})` : undefined,
            at >= 0 && at < 32 ** TIME_CHARS - 1 ? sql`likely(${lt(history.id, idTime(at + 1))})` : undefined))
          .orderBy(desc(history.id)).limit(1)
      : [],
    definition.volume ? usageQuery(db, workspaceId) : [],
  ])
  if (definition.volume && (usage[0]?.bytes ?? 0) >= HISTORY_QUOTA) return null
  const merged = previous[0]
  const id = await historyId(at, seed)
  const next = merged && merged.actor === actor && merged.v === definition.v && definition.merge?.(merged.data, data)

  if (merged && next) {
    // Resolve the candidate inside the guarded statement. If another batch moved it,
    // insert the unmerged event under its own ID instead of losing the change.
    const guard = guarded ? sql`changes() > 0` : sql`1`
    const bytes = rowBytes({ id, type, actor, subject, label, machineId, data })
    const fallbackId = await historyId(at)
    const key = sql`coalesce((SELECT id FROM ${history} WHERE id = ${merged.id}), ${fallbackId})`
    const mergedBytes = rowBytes({ id, type, actor, subject, label, machineId, data: next })
    return [
      () => db.run(sql`INSERT OR IGNORE INTO ${history} (id, workspace_id, at, type, v, subject, label, actor, machine_id, data, bytes)
        SELECT ${key}, ${workspaceId}, ${at}, ${type}, ${definition.v}, ${subject}, ${label}, ${actor}, ${machineId}, ${JSON.stringify(data)}, ${bytes}
        WHERE ${guard} ON CONFLICT(id) DO UPDATE SET
        id = ${id}, at = excluded.at, label = excluded.label, data = ${JSON.stringify(next)}, bytes = ${mergedBytes}`),
      () => usageChange(db, sql`SELECT workspace_id,
        CASE WHEN id = ${id} THEN bytes - ${merged.bytes} ELSE bytes END,
        CASE WHEN id = ${id} THEN 0 ELSE 1 END
        FROM ${history} WHERE id IN (${id}, ${fallbackId})`),
    ]
  }
  return [...unmergedStatements(db, input, definition, data, actor, at, id, guarded)]
}

/** Runs `write` and records `input` in the same batch, only when `write` changed a row. Returns what `write` returns. */
export async function withHistory<Result>(db: Db, write: () => Result, input: HistoryInput | null, actor: Actor, ...after: (() => unknown)[]): Promise<Awaited<Result>> {
  const queries = input && await historyStatements(db, input, actor, true)
  const [result] = await batchQueries(db, [write, ...queries ?? [], ...after])
  return result as Awaited<Result>
}

/** Records an event that has no write of its own. With `seed`, recording the same event again does nothing. */
export async function recordHistory(db: Db, input: HistoryInput, actor: Actor, seed?: string) {
  const queries = await historyStatements(db, input, actor, false, seed)
  if (queries) await batchQueries(db, queries)
}

export interface HistoryBatchItem {
  input: HistoryInput
  actor: Actor
  seed?: string
}

/** Records several events with quota checks inside the write batch. */
export async function recordHistoryBatch(db: Db, items: readonly HistoryBatchItem[]) {
  if (!items.length) return
  const prepared = items.map(item => {
    const definition: HistoryDefinition = historyTypes[item.input.type]
    const data = v.parse(definition.schema, item.input.data) as Record<string, unknown>
    return { ...item, definition, data, at: item.input.at ?? Date.now() }
  })
  const statements: (() => unknown)[] = []
  const mergeable: typeof prepared = []
  for (const item of prepared) {
    if (!item.seed && item.definition.merge && item.input.subject) {
      mergeable.push(item)
      continue
    }
    const id = await historyId(item.at, item.seed)
    statements.push(...unmergedStatements(db, item.input, item.definition, item.data, item.actor, item.at, id, false))
  }
  if (statements.length) await batchQueries(db, statements)
  for (const item of mergeable) await recordHistory(db, item.input, item.actor, item.seed)
}

const cursor = v.pipe(v.string(), v.regex(/^[0-9A-HJKMNP-TV-Z]{26}$/))
const time = v.pipe(v.number(), v.integer(), v.minValue(0))
const limit = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200))
const filters = {
  area: v.optional(v.picklist(historyAreas)),
  type: v.optional(v.pipe(v.string(), v.maxLength(80))),
  subject: v.optional(v.pipe(v.string(), v.maxLength(120))),
  machineId: v.optional(v.pipe(v.string(), v.maxLength(64))),
  actor: v.optional(v.picklist(["owner", "agent", "machine", "system"])),
  q: v.optional(v.pipe(v.string(), v.maxLength(120))),
  before: v.optional(cursor),
}
export const HistoryFilter = v.strictObject({ ...filters, from: v.optional(time), to: v.optional(time), limit: v.optional(limit, 50) })
// A query string carries its numbers as text.
const numeric = <S extends v.GenericSchema<number>>(schema: S) => v.pipe(v.string(), v.transform(Number), schema)
export const HistoryQuery = v.object({ ...filters, from: v.optional(numeric(time)), to: v.optional(numeric(time)), limit: v.optional(numeric(limit), "50") })
export type HistoryFilters = v.InferOutput<typeof HistoryFilter>

export interface HistoryPage {
  entries: HistoryEntry[]
  next: string | null
  usage: { bytes: number; rows: number; quota: number }
}

const historyColumns = {
  id: history.id, at: history.at, type: history.type, v: history.v, subject: history.subject, label: history.label,
  actor: history.actor, machineId: history.machineId, data: history.data,
}

const historyActorKind = sql<string>`(CASE WHEN instr(${history.actor}, ':') > 0 THEN substr(${history.actor}, 1, instr(${history.actor}, ':') - 1) ELSE ${history.actor} END)`

function historyConditions(workspaceId: string, filters: HistoryFilters, hide: HistoryArea[]) {
  const typesIn = (test: (area: HistoryArea) => boolean) => Object.entries(historyTypes).filter(([, d]) => test(d.area)).map(([t]) => t)
  const where: (SQL | undefined)[] = [eq(history.workspaceId, workspaceId)]
  const byType = (type: string) => filters.subject ? eq(history.type, type) : sql`unlikely(${eq(history.type, type)})`
  const areaTypes = filters.area ? typesIn(area => area === filters.area && !hide.includes(area)) : null
  if (hide.length && !areaTypes) where.push(notInArray(history.type, typesIn(area => hide.includes(area))))
  if (filters.type) {
    if (areaTypes?.length) where.push(inArray(history.type, areaTypes))
    where.push(byType(filters.type))
  }
  if (filters.subject) where.push(sql`unlikely(${eq(history.subject, filters.subject)})`)
  if (filters.machineId) where.push(eq(history.machineId, filters.machineId))
  if (filters.actor) where.push(eq(historyActorKind, filters.actor))
  // Every id starts with its event's `at`, so a time range is also a range of ids that the index can seek.
  // The exact `at` filter stays, and a time too large for the 10 characters adds no id bound.
  // `likely()` keeps SQLite on the selective filter indexes (type, subject, machine, actor kind) even with
  // both range bounds when table statistics are absent, while still seeking `id` on `history_workspace_idx`.
  if (filters.from !== undefined) {
    where.push(gte(history.at, filters.from))
    if (filters.from < 32 ** TIME_CHARS) where.push(sql`likely(${gte(history.id, idTime(filters.from))})`)
  }
  if (filters.to !== undefined) {
    where.push(lte(history.at, filters.to))
    if (filters.to < 32 ** TIME_CHARS - 1) where.push(sql`likely(${lt(history.id, idTime(filters.to + 1))})`)
  }
  const q = filters.q?.trim().toLowerCase()
  if (q) where.push(sql`instr(lower(${history.label}), ${q}) > 0`)
  if (filters.before) where.push(sql`likely(${lt(history.id, filters.before)})`)
  return { where, byType, areaTypes }
}

function historyQueryShape(workspaceId: string, filters: HistoryFilters, hide: HistoryArea[]) {
  const { where, byType, areaTypes } = historyConditions(workspaceId, filters, hide)
  const pageLimit = filters.limit + 1
  if (areaTypes && !areaTypes.length) return { kind: "empty" as const, pageLimit }
  if (areaTypes && !filters.type) {
    if (filters.subject) return { kind: "single" as const, condition: and(...where, inArray(history.type, areaTypes)), pageLimit }
    if (areaTypes.length === 1) return { kind: "single" as const, condition: and(...where, byType(areaTypes[0]!)), pageLimit }
    return { kind: "union" as const, areaTypes, where, byType, pageLimit }
  }
  return { kind: "single" as const, condition: and(...where), pageLimit }
}

function historyPageSelectQuery(db: Db, workspaceId: string, filters: HistoryFilters, hide: HistoryArea[]) {
  const shape = historyQueryShape(workspaceId, filters, hide)
  if (shape.kind === "empty") return db.select(historyColumns).from(history).where(sql`0`).limit(0)
  if (shape.kind === "single") return db.select(historyColumns).from(history).where(shape.condition).orderBy(desc(history.id)).limit(shape.pageLimit)
  // SQLite ignores `history_type_idx` for `type IN (...) ORDER BY id DESC` and scans the workspace instead.
  // Per-type top pages merged with UNION ALL let every branch seek `history_type_idx`; `unlikely()` keeps
  // SQLite on `history_type_idx` even with both `from` and `to` bounds when table stats are absent.
  const branches = shape.areaTypes.map((type, i) =>
    db.select().from(
      db.select(historyColumns).from(history).where(and(...shape.where, shape.byType(type))).orderBy(desc(history.id)).limit(shape.pageLimit).as(`h${i}`),
    ),
  )
  // D1 permits at most five SELECT terms per compound. Keep the newest page
  // from each group since older rows cannot enter the global page.
  let aliasId = shape.areaTypes.length
  while (branches.length > 5) {
    const [a, b, ...others] = branches.splice(0, 5)
    const group = unionAll(a!, b!, ...others).orderBy(desc(history.id)).limit(shape.pageLimit)
    branches.push(db.select().from(group.as(`h${aliasId++}`)))
  }
  const [first, second, ...rest] = branches
  return unionAll(first!, second!, ...rest).orderBy(desc(history.id)).limit(shape.pageLimit)
}

function historyIdSelectQuery(db: Db, workspaceId: string, filters: HistoryFilters, hide: HistoryArea[]) {
  const shape = historyQueryShape(workspaceId, filters, hide)
  if (shape.kind === "empty") return db.select({ id: history.id }).from(history).where(sql`0`).limit(0)
  if (shape.kind === "single") return db.select({ id: history.id }).from(history).where(shape.condition).orderBy(desc(history.id)).limit(shape.pageLimit)
  const branches = shape.areaTypes.map((type, i) =>
    db.select().from(
      db.select({ id: history.id }).from(history).where(and(...shape.where, shape.byType(type))).orderBy(desc(history.id)).limit(shape.pageLimit).as(`h${i}`),
    ),
  )
  let aliasId = shape.areaTypes.length
  while (branches.length > 5) {
    const [a, b, ...others] = branches.splice(0, 5)
    const group = unionAll(a!, b!, ...others).orderBy(desc(history.id)).limit(shape.pageLimit)
    branches.push(db.select().from(group.as(`h${aliasId++}`)))
  }
  const [first, second, ...rest] = branches
  return unionAll(first!, second!, ...rest).orderBy(desc(history.id)).limit(shape.pageLimit)
}

function historyPageQueries(db: Db, workspaceId: string, filters: HistoryFilters, hide: HistoryArea[]) {
  const pageQuery = () => historyPageSelectQuery(db, workspaceId, filters, hide)
  return [pageQuery, () => usageQuery(db, workspaceId)] as const
}

function buildHistoryPage(rows: StoredHistory[], usage: { bytes: number; rows: number } | undefined, pageSize: number): HistoryPage {
  const page = rows.slice(0, pageSize)
  return {
    entries: page.map(row => readHistory(row)),
    next: rows.length > pageSize ? page.at(-1)!.id : null,
    usage: { bytes: usage?.bytes ?? 0, rows: usage?.rows ?? 0, quota: HISTORY_QUOTA },
  }
}

export type WorkspaceHistoryResponse =
  | { status: 304; etag: string }
  | { status: 200; etag: string; body: HistoryPage }

function workspaceHistoryMetaQuery(db: Db, userId: string, workspaceId: string, pageIds: SQL<string> = sql<string>`''`) {
  return db.select({
    id: everyplaceWorkspaces.id,
    pageIds: pageIds.as("page_ids"),
    rows: sql<number>`coalesce(${historyUsage.rows}, 0)`.mapWith(Number).as("rows"),
    bytes: sql<number>`coalesce(${historyUsage.bytes}, 0)`.mapWith(Number).as("bytes"),
  }).from(everyplaceWorkspaces)
    .leftJoin(historyUsage, eq(historyUsage.workspaceId, everyplaceWorkspaces.id))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
}

function historyScopeKey(workspaceId: string, filters: HistoryFilters, hide: readonly HistoryArea[]) {
  return JSON.stringify({
    workspaceId,
    area: filters.area ?? null,
    type: filters.type ?? null,
    subject: filters.subject ?? null,
    machineId: filters.machineId ?? null,
    actor: filters.actor ?? null,
    q: filters.q?.trim().toLowerCase() ?? null,
    from: filters.from ?? null,
    to: filters.to ?? null,
    before: filters.before ?? null,
    limit: filters.limit,
    hide: [...hide].sort(),
  })
}

function formatHistoryEtag(scopeKey: string, meta: { pageIds: string; rows: number; bytes: number }) {
  const digest = createHash("sha256")
    .update(scopeKey)
    .update("\0")
    .update(meta.pageIds)
    .update("\0")
    .update(String(meta.rows))
    .update("\0")
    .update(String(meta.bytes))
    .digest("hex")
  return `W/"${digest}"`
}

/** The newest events first, `limit` at a time. Pass `next` as `before` for the page after. */
export async function historyPage(db: Db, workspaceId: string, filters: HistoryFilters, hide: HistoryArea[] = []): Promise<HistoryPage> {
  const [rows, usage] = await batchQueries(db, historyPageQueries(db, workspaceId, filters, hide))
  return buildHistoryPage(rows, usage[0], filters.limit)
}

/** Checks workspace ownership and serves a conditional history page with weak ETag revalidation. */
export async function workspaceHistoryResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  filters: HistoryFilters,
  hide: HistoryArea[] = [],
  ifNoneMatch?: string | null,
): Promise<WorkspaceHistoryResponse> {
  const scopeKey = historyScopeKey(workspaceId, filters, hide)
  if (ifNoneMatch) {
    // Merges replace the event ID even when neither usage nor the newest event changes.
    // Read only the filtered page's IDs, including the lookahead that determines next.
    const ids = historyIdSelectQuery(db, workspaceId, filters, hide)
    const [meta] = await workspaceHistoryMetaQuery(db, userId, workspaceId, sql<string>`(SELECT coalesce(group_concat(id, ','), '') FROM (${ids}))`)
    if (!meta) throw new HTTPError({ status: 404, message: "No profile with that id." })
    const etag = formatHistoryEtag(scopeKey, meta)
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
    // The filters already ran, so read the page by its IDs. A merge since then replaces an ID; then the page is read again.
    const pageIds = meta.pageIds ? meta.pageIds.split(",") : []
    const rows = pageIds.length
      ? await db.select(historyColumns).from(history)
          .where(sql`${history.id} IN (SELECT value FROM json_each(${JSON.stringify(pageIds)}))`).orderBy(desc(history.id))
      : []
    if (rows.length === pageIds.length) return { status: 200, etag, body: buildHistoryPage(rows, meta, filters.limit) }
  }
  const [pageQuery] = historyPageQueries(db, workspaceId, filters, hide)
  const [metaRows, rows] = await batchQueries(db, [
    () => workspaceHistoryMetaQuery(db, userId, workspaceId),
    pageQuery,
  ] as const)
  const meta = metaRows[0]
  if (!meta) throw new HTTPError({ status: 404, message: "No profile with that id." })
  const etag = formatHistoryEtag(scopeKey, { ...meta, pageIds: rows.map(row => row.id).join(",") })
  return { status: 200, etag, body: buildHistoryPage(rows, meta, filters.limit) }
}

/** Checks workspace ownership and loads a history page in a single D1 batch round-trip. */
export async function workspaceHistoryPage(db: Db, userId: string, workspaceId: string, filters: HistoryFilters, hide: HistoryArea[] = []): Promise<HistoryPage> {
  const [owned, rows, usage] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    ...historyPageQueries(db, workspaceId, filters, hide),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return buildHistoryPage(rows, usage[0], filters.limit)
}
