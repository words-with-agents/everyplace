import { and, eq, inArray, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { readPreferenceName } from "../../shared/read-preference.ts"
import { everyplaceItems, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { history, historyUsage } from "../databases/default/history.ts"
import { batchQueries, nameInUse, newId, ownWorkspaceQuery, type Db, type Item, type ItemInput } from "./everyplace.ts"
import { saveItemsBatchInput } from "./everyplace-schemas.ts"
import { guardedItemHistoryInsert, historyId, OWNER, type Actor } from "./history.ts"
import { skillActions } from "./skill-authorship.ts"

export const ITEMS_BATCH_CHUNK_SIZE = 25

export async function getImportItemBodies(db: Db, userId: string, workspaceId: string, ids: string[]) {
  const rows = await db.select({
    id: everyplaceItems.id,
    version: everyplaceItems.version,
    body: everyplaceItems.body,
  }).from(everyplaceItems).where(and(
    inArray(everyplaceItems.workspaceId, ownWorkspaceQuery(db, userId, workspaceId)),
    inArray(everyplaceItems.kind, ["skill", "instruction"]),
    inArray(everyplaceItems.id, ids),
  ))
  if (rows.length !== ids.length) throw new HTTPError({ status: 404, message: "Some library items could not be found." })
  return rows
}

export type ItemsBatchEntryResult =
  | { ok: true; item: Item }
  | { ok: false; status: number; message: string }

export interface ItemsBatchResponse {
  results: ItemsBatchEntryResult[]
  revision?: number
}

export interface SaveItemsBatchRequest {
  items: ItemInput[]
  profile?: string
}

type CreatedItemRow = Pick<
  typeof everyplaceItems.$inferSelect,
  "id" | "kind" | "name" | "body" | "source" | "version" | "updatedAt" | "files" | "grantId" | "optIn"
>

interface RawUpdatedItemRow {
  id: string
  kind: Item["kind"]
  name: string
  body: string
  source: string
  version: number
  updatedAt: number
  files: string | Record<string, string> | null
  grantId: string | null
  optIn: number | boolean
}

const itemReturningColumns = {
  id: everyplaceItems.id,
  kind: everyplaceItems.kind,
  name: everyplaceItems.name,
  body: everyplaceItems.body,
  source: everyplaceItems.source,
  version: everyplaceItems.version,
  updatedAt: everyplaceItems.updatedAt,
  files: everyplaceItems.files,
  grantId: everyplaceItems.grantId,
  optIn: everyplaceItems.optIn,
}

function isItemKind(value: unknown): value is Item["kind"] {
  return value === "skill" || value === "connection" || value === "script" || value === "instruction"
}

function parseFiles(value: unknown): Record<string, string> | null {
  if (!value) return null
  let candidate: unknown = value
  if (typeof value === "string") {
    try {
      candidate = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(candidate)) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

function rowToItem(row: unknown): Item | null {
  if (!row || typeof row !== "object") return null
  const rec = Object.fromEntries(Object.entries(row))
  const { id, kind, name, body, source, version, updatedAt, files, grantId, optIn } = rec
  if (
    typeof id !== "string"
    || !isItemKind(kind)
    || typeof name !== "string"
    || typeof body !== "string"
    || typeof source !== "string"
    || typeof version !== "number"
    || typeof updatedAt !== "number"
  ) {
    return null
  }
  const parsedFiles = parseFiles(files)
  return {
    id,
    kind,
    name,
    body,
    source,
    version,
    updatedAt,
    ...(parsedFiles && { files: parsedFiles, managed: true }),
    ...(typeof grantId === "string" && grantId ? { shared: true } : {}),
    ...(optIn ? { optIn: true } : {}),
  }
}

function extractFirstItem(batchResult: unknown): Item | null {
  if (!Array.isArray(batchResult) || batchResult.length === 0) return null
  return rowToItem(batchResult[0])
}

function extractRevision(batchResult: unknown): number | undefined {
  if (!Array.isArray(batchResult) || batchResult.length === 0) return undefined
  const first: unknown = batchResult[0]
  if (first && typeof first === "object" && "revision" in first && typeof first.revision === "number") {
    return first.revision
  }
  return undefined
}

/**
 * Mirrors `keepInstructionsOffStatement` in `server/utils/everyplace.ts`, for a run of new instructions.
 * They all inherit the same agents, so those are read once. Joining the saved items skips the ids
 * whose insert hit a name conflict, which would otherwise violate the foreign key.
 */
function guardedKeepInstructionsOff(db: Db, workspaceId: string, itemIds: string[]) {
  const ids = JSON.stringify(itemIds)
  const off = sql`
    WITH instructions AS (
      SELECT id, opt_in FROM ${everyplaceItems} WHERE workspace_id = ${workspaceId} AND kind = 'instruction' AND id NOT IN (SELECT value FROM json_each(${ids}))
    ), shared_count AS (SELECT count(*) AS total FROM instructions WHERE NOT opt_in)
    SELECT exclusions.machine_id, exclusions.agent FROM skill_exclusions AS exclusions
      JOIN instructions ON instructions.id = exclusions.item_id CROSS JOIN shared_count
    WHERE (NOT instructions.opt_in OR (shared_count.total = 0 AND NOT exclusions.automatic))
    GROUP BY exclusions.machine_id, exclusions.agent, shared_count.total
    HAVING shared_count.total = 0 OR count(*) = shared_count.total`
  return () => db.run(sql`INSERT OR IGNORE INTO skill_exclusions (machine_id, item_id, agent)
    SELECT machine_id, created.id, agent FROM (${off}) CROSS JOIN ${everyplaceItems} AS created
    WHERE created.id IN (SELECT value FROM json_each(${ids}))`)
}

/**
 * Creates or updates up to 200 items in batched D1 round-trips (max 25 items per D1 batch).
 * Isolates per-item conflicts without throwing, rolling back siblings, or writing phantom history.
 */
export async function saveItemsBatch(
  db: Db,
  userId: string,
  workspaceId: string,
  input: SaveItemsBatchRequest,
  by: Actor = OWNER,
): Promise<ItemsBatchResponse> {
  const validated = v.safeParse(saveItemsBatchInput, input)
  if (!validated.success) {
    throw new HTTPError({ status: 400, message: validated.issues[0]?.message ?? "Invalid batch payload." })
  }
  const parsed = validated.output

  // Single up-front ownership & profile check: stranger -> 404, profile mismatch -> 409 before any write.
  const [workspace] = await db
    .select({ importProfile: everyplaceWorkspaces.importProfile, revision: everyplaceWorkspaces.revision })
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!workspace) throw new HTTPError({ status: 404, message: "No profile with that id." })

  if (parsed.profile !== undefined && parsed.profile !== workspace.importProfile) {
    throw new HTTPError({ status: 409, message: "This import targets a different profile." })
  }
  for (const item of parsed.items) {
    if (item.profile !== undefined && item.profile !== workspace.importProfile) {
      throw new HTTPError({ status: 409, message: "This import targets a different profile." })
    }
  }

  const results: (ItemsBatchEntryResult | undefined)[] = Array.from({ length: parsed.items.length })
  interface ExecutableEntry {
    index: number
    item: v.InferOutput<typeof saveItemsBatchInput>["items"][number]
  }
  const executable: ExecutableEntry[] = []

  for (let index = 0; index < parsed.items.length; index++) {
    const item = parsed.items[index]!
    if (item.machineId) {
      results[index] = { ok: false, status: 400, message: "Computer-specific instructions must be saved individually." }
      continue
    }
    if (item.id && item.version === undefined) {
      results[index] = { ok: false, status: 400, message: "Pass the version you edited." }
      continue
    }
    executable.push({ index, item })
  }

  const now = Date.now()
  let succeeded = 0
  let latestRevision: number | undefined

  for (let start = 0; start < executable.length; start += ITEMS_BATCH_CHUNK_SIZE) {
    const chunk = executable.slice(start, start + ITEMS_BATCH_CHUNK_SIZE)
    const statements: (() => unknown)[] = []
    const itemResultPositions: { entry: ExecutableEntry; pos: number; isUpdate: boolean }[] = []
    const histIds: string[] = []
    let newInstructions: string[] = []
    const keepNewInstructionsOff = () => {
      if (newInstructions.length > 0) statements.push(guardedKeepInstructionsOff(db, workspaceId, newInstructions))
      newInstructions = []
    }

    for (const entry of chunk) {
      const { item } = entry
      const source = item.source ?? ""
      const histId = await historyId(now)
      histIds.push(histId)

      if (!item.id) {
        const id = newId("it_")
        const authorship = item.kind === "skill"
          ? skillActions["skill.created"]({ subject: id, at: now, principal: { id: userId } })
          : null
        const pos = statements.length
        itemResultPositions.push({ entry, pos, isUpdate: false })
        statements.push(() =>
          db.insert(everyplaceItems)
            .values({
              id,
              workspaceId,
              kind: item.kind,
              name: item.name,
              body: item.body,
              source,
              version: 1,
              updatedAt: now,
              authorship,
              optIn: false,
            })
            .onConflictDoNothing({ target: [everyplaceItems.workspaceId, everyplaceItems.kind, everyplaceItems.name] })
            .returning(itemReturningColumns),
        )

        statements.push(guardedItemHistoryInsert(db, {
          workspaceId, type: "item.created", subject: `item:${id}`, label: item.name,
          data: { kind: item.kind, version: 1 },
        }, by, now, histId))
        if (item.kind === "instruction") newInstructions.push(id)
      } else {
        // An update can turn an item into an instruction or back, which changes what new ones inherit.
        keepNewInstructionsOff()
        const itemId = item.id
        const prevVersion = item.version!
        const nextVersion = prevVersion + 1
        const authorship = item.kind === "skill"
          ? skillActions["skill.updated"]({ subject: itemId, at: now, principal: { id: userId } })
          : null
        const authorshipJson = authorship ? JSON.stringify(authorship) : null
        const pos = statements.length
        itemResultPositions.push({ entry, pos, isUpdate: true })
        statements.push(() =>
          db.all<RawUpdatedItemRow>(sql`UPDATE OR IGNORE ${everyplaceItems}
            SET kind = ${item.kind},
                name = ${item.name},
                body = ${item.body},
                source = ${source},
                version = ${nextVersion},
                updated_at = ${now},
                authorship = ${authorshipJson}
            WHERE id = ${itemId}
              AND workspace_id = ${workspaceId}
              AND version = ${prevVersion}
              AND digest IS NULL
              AND read_preference IS NULL
              AND NOT (opt_in = 1 AND name = ${readPreferenceName})
            RETURNING id, kind, name, body, source, version,
              updated_at AS updatedAt, files, grant_id AS grantId, opt_in AS optIn`),
        )

        statements.push(guardedItemHistoryInsert(db, {
          workspaceId, type: "item.updated", subject: `item:${itemId}`, label: item.name,
          data: { kind: item.kind, from: prevVersion, to: nextVersion },
        }, by, now, histId))
      }
    }

    keepNewInstructionsOff()

    // Aggregate history_usage once per chunk from only the history rows that actually passed changes() > 0.
    const histIdParams = sql.join(histIds.map(id => sql`${id}`), sql`, `)
    statements.push(() =>
      db.run(sql`INSERT INTO ${historyUsage} (workspace_id, bytes, rows)
        SELECT workspace_id, sum(bytes), count(*)
        FROM ${history}
        WHERE workspace_id = ${workspaceId} AND id IN (${histIdParams})
        GROUP BY workspace_id
        ON CONFLICT (workspace_id) DO UPDATE SET bytes = bytes + excluded.bytes, rows = rows + excluded.rows`),
    )

    // Read current revision inside the same batch (item_revision_insert / item_revision_update triggers advance it).
    const revisionPos = statements.length
    statements.push(() =>
      db.select({ revision: everyplaceWorkspaces.revision })
        .from(everyplaceWorkspaces)
        .where(eq(everyplaceWorkspaces.id, workspaceId)),
    )

    const rawOutputs = await batchQueries(db, statements)
    const failedUpdates: ExecutableEntry[] = []

    for (const { entry, pos, isUpdate } of itemResultPositions) {
      const saved = extractFirstItem(rawOutputs[pos])
      if (saved) {
        results[entry.index] = { ok: true, item: saved }
        succeeded++
      } else if (!isUpdate) {
        results[entry.index] = {
          ok: false,
          status: 409,
          message: nameInUse(entry.item),
        }
      } else {
        failedUpdates.push(entry)
      }
    }

    const chunkRevision = extractRevision(rawOutputs[revisionPos])
    if (chunkRevision !== undefined) latestRevision = chunkRevision

    if (failedUpdates.length > 0) {
      const failedIds = [...new Set(failedUpdates.map(entry => entry.item.id!))]
      const currentRows = await db
        .select({
          id: everyplaceItems.id,
          name: everyplaceItems.name,
          version: everyplaceItems.version,
          digest: everyplaceItems.digest,
          optIn: everyplaceItems.optIn,
          readPreference: everyplaceItems.readPreference,
        })
        .from(everyplaceItems)
        .where(and(eq(everyplaceItems.workspaceId, workspaceId), inArray(everyplaceItems.id, failedIds)))
      const byId = new Map(currentRows.map(row => [row.id, row]))
      for (const entry of failedUpdates) {
        const current = byId.get(entry.item.id!)
        if (!current) {
          results[entry.index] = { ok: false, status: 404, message: "No item with that id." }
        } else if (current.digest) {
          results[entry.index] = { ok: false, status: 409, message: "Use the skill release editor to publish a change." }
        } else if (current.readPreference || (current.optIn && current.name === readPreferenceName)) {
          results[entry.index] = { ok: false, status: 409, message: "Refresh the verified reads in Connections before saving this preference." }
        } else if (current.version !== entry.item.version) {
          results[entry.index] = { ok: false, status: 409, message: "Someone saved this item after you opened it." }
        } else {
          results[entry.index] = {
            ok: false,
            status: 409,
            message: nameInUse(entry.item),
          }
        }
      }
    }
  }

  const finalResults: ItemsBatchEntryResult[] = results.map(entry =>
    entry ?? { ok: false, status: 500, message: "Item was not processed." },
  )
  return succeeded > 0 && latestRevision !== undefined
    ? { results: finalResults, revision: latestRevision }
    : { results: finalResults }
}

// Keep unused type reference out of dead code while documenting expected Drizzle insert row shape.
export type { CreatedItemRow }
