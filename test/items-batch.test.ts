import { itemBatches } from "../shared/items-batch.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { transformSync } from "esbuild"
import * as vue from "vue"
import { compileScript, parse } from "vue/compiler-sfc"
import { and, eq, sql } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import * as v from "valibot"
import { readPreference, readPreferenceName } from "../shared/read-preference.ts"
import { user } from "../server/databases/default/auth.ts"
import { everyplaceWorkspaces, skillActivity, skillExclusions } from "../server/databases/default/everyplace.ts"
import { history, historyUsage } from "../server/databases/default/history.ts"
import { createWorkspace, deviceSyncFromToken, getWorkspace, saveItem, setSkillTarget, type Db, type Item, type ItemInput } from "../server/utils/everyplace.ts"
import { saveItemsBatchInput } from "../server/utils/everyplace-schemas.ts"
import { saveItemsBatch, type ItemsBatchResponse } from "../server/utils/items-batch.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import { skillLibrary } from "../server/utils/skill-library.ts"
import { pairComputer, privateWorkspaces, seededDb, testDb } from "./helpers.ts"
import { addImportItem, importSource, importStatus, indexImportItems, legacySkillUpdate, reviewImport, reviewInventory } from "../app/utils/executor-import.ts"

type D1ClientArg = Parameters<typeof drizzleD1>[0]

function toSqlParams(params: unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array) {
      return value
    }
    return String(value)
  })
}

/** Wraps an in-memory SQLite database in a D1-compatible Drizzle instance that counts D1 RPCs and verifies unique column names. */
function trackedD1() {
  const { db: rawDb, migrate } = seededDb()
  migrate()
  const sqlite: DatabaseSync = rawDb.$client
  const queries: { sql: string; params: unknown[] }[] = []
  let batchCalls = 0
  let batchStatements = 0

  function makePrepared(query: string, params: unknown[]) {
    return {
      bind(...nextParams: unknown[]) {
        return makePrepared(query, nextParams)
      },
      async raw<T = unknown[]>() {
        queries.push({ sql: query, params })
        const stmt = sqlite.prepare(query)
        stmt.setReturnArrays(true)
        const rows = stmt.all(...toSqlParams(params))
        const empty: T[] = []
        return Array.isArray(rows) ? rows : empty
      },
      async all<T = Record<string, unknown>>() {
        queries.push({ sql: query, params })
        const stmt = sqlite.prepare(query)
        const names = stmt.columns().map(column => column.name)
        assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], `Duplicate D1 column names in: ${query}`)
        const results = stmt.all(...toSqlParams(params))
        const empty: T[] = []
        return {
          results: Array.isArray(results) ? results : empty,
          success: true,
          meta: { duration: 0, size_after: 0, rows_read: 0, rows_written: 0, last_row_id: 0, changed_db: false, changes: 0 },
        }
      },
      async first<T = unknown>() {
        const { results } = await this.all<T>()
        return results[0] ?? null
      },
      async run() {
        queries.push({ sql: query, params })
        const stmt = sqlite.prepare(query)
        const info = stmt.run(...toSqlParams(params))
        return {
          results: [],
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: 0,
            rows_written: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
            changed_db: Number(info.changes) > 0,
            changes: Number(info.changes),
          },
        }
      },
    }
  }

  const client: D1ClientArg = {
    prepare(query: string) {
      return makePrepared(query, [])
    },
    async batch<T = unknown>(statements: readonly { all<U = T>(): Promise<{ results: U[]; success: boolean; meta: Record<string, unknown> }> }[]) {
      batchCalls++
      batchStatements += statements.length
      const out = []
      for (const stmt of statements) {
        out.push(await stmt.all<T>())
      }
      return out
    },
  }

  const db: Db = drizzleD1(client)
  return {
    db,
    rawDb,
    sqlite,
    queries,
    reset() {
      queries.length = 0
      batchCalls = 0
      batchStatements = 0
    },
    rpcs() {
      return queries.length - batchStatements + batchCalls
    },
    batchCalls() {
      return batchCalls
    },
  }
}

async function assertHistoryUsageExact(db: Db, workspaceId: string) {
  const [actual] = await db
    .select({
      rows: sql<number>`count(*)`.mapWith(Number),
      bytes: sql<number>`coalesce(sum(${history.bytes}), 0)`.mapWith(Number),
    })
    .from(history)
    .where(eq(history.workspaceId, workspaceId))
  const [tracked] = await db
    .select({ rows: historyUsage.rows, bytes: historyUsage.bytes })
    .from(historyUsage)
    .where(eq(historyUsage.workspaceId, workspaceId))
  assert.equal(tracked?.rows ?? 0, actual?.rows ?? 0, "history_usage.rows must equal actual history row count")
  assert.equal(tracked?.bytes ?? 0, actual?.bytes ?? 0, "history_usage.bytes must equal sum(history.bytes)")
}

function makeSkill(index: number, overrides: Partial<ItemInput> = {}): ItemInput {
  return {
    kind: "skill",
    name: `skill-${index}`,
    body: `---\nname: skill-${index}\ndescription: Skill ${index}\n---\n\nSteps for ${index}.\n`,
    source: "file:test",
    ...overrides,
  }
}

test("saveItemsBatch creates 20 items in 2 D1 RPCs with accurate history, skill_activity, and revision", async () => {
  const { db, reset, rpcs } = trackedD1()
  const ws = await createWorkspace(db, "owner", "Personal")
  const items = Array.from({ length: 20 }, (_, i) => makeSkill(i))

  reset()
  const res = await saveItemsBatch(db, "owner", ws.id, { items })
  assert.equal(rpcs(), 2, "20 creates should take 2 D1 RPCs (1 workspace check + 1 write batch)")
  assert.equal(res.results.length, 20)
  assert.equal(res.revision, 20)

  for (let i = 0; i < 20; i++) {
    const entry = res.results[i]!
    assert.equal(entry.ok, true)
    if (entry.ok) {
      assert.equal(entry.item.name, `skill-${i}`)
      assert.equal(entry.item.version, 1)
      assert.equal(entry.item.source, "file:test")
    }
  }

  const wsDetail = await getWorkspace(db, "owner", ws.id)
  assert.equal(wsDetail.items.length, 20)
  assert.equal(wsDetail.revision, 20)

  const histRows = await db.select().from(history).where(eq(history.workspaceId, ws.id))
  assert.equal(histRows.length, 20)
  assert.ok(histRows.every(row => row.type === "item.created"))
  await assertHistoryUsageExact(db, ws.id)

  const activityRows = await db.select().from(skillActivity)
  assert.equal(activityRows.length, 20)
})

test("saveItemsBatch creates 50 items across two 25-item chunks in <= 3 D1 RPCs (vs 50 for saveItem)", async () => {
  const batchEnv = trackedD1()
  const batchWs = await createWorkspace(batchEnv.db, "owner", "Personal")
  const fiftyItems = Array.from({ length: 50 }, (_, i) => makeSkill(i))

  batchEnv.reset()
  const batchRes = await saveItemsBatch(batchEnv.db, "owner", batchWs.id, { items: fiftyItems })
  const batchRpcs = batchEnv.rpcs()
  assert.equal(batchRes.results.length, 50)
  assert.ok(batchRes.results.every(r => r.ok))
  assert.equal(batchRes.revision, 50)
  assert.ok(batchRpcs <= 3, `Expected <= 3 D1 RPCs for 50 creates, got ${batchRpcs}`)
  assert.equal(batchEnv.batchCalls(), 2, "50 creates should dispatch 2 D1 batch chunks of 25")
  await assertHistoryUsageExact(batchEnv.db, batchWs.id)

  const singleEnv = trackedD1()
  const singleWs = await createWorkspace(singleEnv.db, "owner", "Personal")
  singleEnv.reset()
  for (const item of fiftyItems) {
    await saveItem(singleEnv.db, "owner", singleWs.id, item)
  }
  const singleRpcs = singleEnv.rpcs()
  assert.equal(singleRpcs, fiftyItems.length, "saveItem takes one D1 RPC per untargeted create")
  assert.ok(singleRpcs / batchRpcs >= 16, `Expected >= 16x fewer D1 RPCs, got ${singleRpcs} vs ${batchRpcs}`)
})

test("saveItemsBatch handles mixed creates and updates in 3 D1 RPCs preserving index order", async () => {
  const { db, reset, rpcs } = trackedD1()
  const ws = await createWorkspace(db, "owner", "Personal")

  // Seed 25 items to update
  const seed = await saveItemsBatch(db, "owner", ws.id, {
    items: Array.from({ length: 25 }, (_, i) => makeSkill(i)),
  })
  const existing = seed.results.map((r) => {
    assert.equal(r.ok, true)
    if (!r.ok) throw new Error("unexpected failure")
    return r.item
  })

  // Interleave 25 updates and 25 new creates (connections, scripts, instructions, skills)
  const mixed: ItemInput[] = []
  for (let i = 0; i < 25; i++) {
    const prev = existing[i]!
    mixed.push({
      id: prev.id,
      version: prev.version,
      kind: "skill",
      name: prev.name,
      body: `Updated body ${i}`,
      source: "file:updated",
    })
    if (i % 3 === 0) {
      mixed.push({ kind: "connection", name: `Conn ${i}`, body: `https://mcp${i}.example.org/mcp` })
    } else if (i % 3 === 1) {
      mixed.push({ kind: "script", name: `script-${i}.sh`, body: `echo ${i}` })
    } else {
      mixed.push({ kind: "instruction", name: `rules-${i}.md`, body: `Rule ${i}` })
    }
  }

  reset()
  const res = await saveItemsBatch(db, "owner", ws.id, { items: mixed })
  assert.equal(rpcs(), 3, "25 updates + 25 creates should take 3 D1 RPCs")
  assert.equal(res.results.length, 50)
  assert.equal(res.revision, 75)

  for (let i = 0; i < 25; i++) {
    const upd = res.results[i * 2]!
    const crt = res.results[i * 2 + 1]!
    assert.equal(upd.ok, true)
    assert.equal(crt.ok, true)
    if (upd.ok) {
      assert.equal(upd.item.id, existing[i]!.id)
      assert.equal(upd.item.version, 2)
      assert.equal(upd.item.body, `Updated body ${i}`)
    }
    if (crt.ok) {
      assert.equal(crt.item.version, 1)
    }
  }

  const histRows = await db.select().from(history).where(eq(history.workspaceId, ws.id))
  assert.equal(histRows.filter(r => r.type === "item.created").length, 50)
  assert.equal(histRows.filter(r => r.type === "item.updated").length, 25)
  await assertHistoryUsageExact(db, ws.id)
})

test("duplicate name conflict on create is isolated (409), siblings succeed, and zero phantom history is recorded", async () => {
  const { db } = trackedD1()
  const ws = await createWorkspace(db, "owner", "Personal")
  await saveItem(db, "owner", ws.id, makeSkill(0))

  // Batch contains:
  // [0] new skill-1 (succeeds)
  // [1] duplicate of pre-existing skill-0 (409)
  // [2] new skill-2 (succeeds)
  // [3] intra-batch duplicate of skill-1 (409)
  // [4] new skill-3 (succeeds)
  const res = await saveItemsBatch(db, "owner", ws.id, {
    items: [makeSkill(1), makeSkill(0), makeSkill(2), makeSkill(1), makeSkill(3)],
  })
  assert.equal(res.results.length, 5)
  assert.equal(res.results[0]!.ok, true)
  assert.deepEqual(res.results[1], { ok: false, status: 409, message: "This profile already has a skill named skill-0." })
  assert.equal(res.results[2]!.ok, true)
  assert.deepEqual(res.results[3], { ok: false, status: 409, message: "This profile already has a skill named skill-1." })
  assert.equal(res.results[4]!.ok, true)
  assert.equal(res.revision, 4)

  const wsDetail = await getWorkspace(db, "owner", ws.id)
  assert.deepEqual(wsDetail.items.map(i => i.name).sort(), ["skill-0", "skill-1", "skill-2", "skill-3"])

  const histRows = await db.select().from(history).where(eq(history.workspaceId, ws.id))
  assert.equal(histRows.length, 4, "no phantom history rows for the 2 conflicting creates")
  await assertHistoryUsageExact(db, ws.id)
})

test("stale version, managed digest, readPreference, rename collision, missing id, and missing version conflicts on update are isolated with zero phantom history", async () => {
  const { db, rawDb } = trackedD1()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Personal")
  const { machineId } = await pairComputer(rawDb, "owner", ws.id, "Laptop")

  // 1. Normal skill (v1 -> v2 so v1 is stale)
  const normal = await saveItem(db, "owner", ws.id, makeSkill(1))
  await saveItem(db, "owner", ws.id, { ...makeSkill(1), id: normal.id, version: 1, body: "v2 body" })

  // 2. Managed skill (has digest)
  const library = await skillLibrary(db, "owner", ws.id, { email: "owner@example.org", emailVerified: true })
  const { itemId: managedId } = await library.run({
    action: "publish",
    name: "managed-skill",
    body: "---\nname: managed-skill\ndescription: Managed\n---\nBody",
    files: { "ref.md": "Ref" },
  })

  // 3. Managed readPreference instruction (has read_preference + opt_in=1 + readPreferenceName)
  const conn = await saveItem(db, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  await saveInventory(db, "owner", ws.id, {
    profile: "Personal",
    version: 0,
    apps: [{ slug: "docs", accounts: ["saved"], connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  const prefBody = readPreference([{ status: "direct", name: "Docs" }], "Personal", machineId)!
  const prefItem = await saveItem(db, "owner", ws.id, {
    kind: "instruction",
    name: readPreferenceName,
    body: prefBody,
    profile: "Personal",
    machineId,
  })

  // 4. Two skills for rename collision + one valid sibling update
  const renameSrc = await saveItem(db, "owner", ws.id, makeSkill(2))
  const renameTarget = await saveItem(db, "owner", ws.id, makeSkill(3))
  const validUpdateTarget = await saveItem(db, "owner", ws.id, makeSkill(4))

  const histCountBefore = (await db.select().from(history).where(eq(history.workspaceId, ws.id))).length
  await assertHistoryUsageExact(db, ws.id)

  const res = await saveItemsBatch(db, "owner", ws.id, {
    items: [
      // [0] Stale version (passing v1 when stored is v2) -> 409
      { id: normal.id, version: 1, kind: "skill", name: normal.name, body: "stale edit" },
      // [1] Managed skill with digest -> 409
      { id: managedId, version: 1, kind: "skill", name: "managed-skill", body: "overwrite managed" },
      // [2] Managed readPreference -> 409
      { id: prefItem.id, version: 1, kind: "instruction", name: readPreferenceName, body: "tampered pref" },
      // [3] Rename collision (renaming skill-2 to skill-3) -> 409
      { id: renameSrc.id, version: 1, kind: "skill", name: renameTarget.name, body: "renamed" },
      // [4] Missing item id -> 404
      { id: "it_doesnotexist123", version: 1, kind: "skill", name: "ghost", body: "ghost" },
      // [5] Missing version on update -> 400
      { id: validUpdateTarget.id, kind: "skill", name: validUpdateTarget.name, body: "no version" },
      // [6] Valid sibling update -> ok
      { id: validUpdateTarget.id, version: 1, kind: "skill", name: validUpdateTarget.name, body: "valid update" },
      // [7] Valid sibling create -> ok
      makeSkill(5),
    ],
  })

  assert.deepEqual(res.results[0], { ok: false, status: 409, message: "Someone saved this item after you opened it." })
  assert.deepEqual(res.results[1], { ok: false, status: 409, message: "Use the skill release editor to publish a change." })
  assert.deepEqual(res.results[2], { ok: false, status: 409, message: "Refresh the verified reads in Connections before saving this preference." })
  assert.deepEqual(res.results[3], { ok: false, status: 409, message: "This profile already has a skill named skill-3." })
  assert.deepEqual(res.results[4], { ok: false, status: 404, message: "No item with that id." })
  assert.deepEqual(res.results[5], { ok: false, status: 400, message: "Pass the version you edited." })
  assert.equal(res.results[6]!.ok, true)
  if (res.results[6]!.ok) {
    assert.equal(res.results[6]!.item.version, 2)
    assert.equal(res.results[6]!.item.body, "valid update")
  }
  assert.equal(res.results[7]!.ok, true)
  if (res.results[7]!.ok) {
    assert.equal(res.results[7]!.item.name, "skill-5")
  }

  // Only the 2 successful writes (indices 6 and 7) should have written history!
  const histAfter = await db.select().from(history).where(eq(history.workspaceId, ws.id))
  assert.equal(histAfter.length, histCountBefore + 2, "exactly 2 new history rows; 0 phantom history for the 6 failures")
  await assertHistoryUsageExact(db, ws.id)
})

test("all-conflicting batch leaves workspace revision, history, and history_usage untouched", async () => {
  const { db } = trackedD1()
  const ws = await createWorkspace(db, "owner", "Personal")
  const existing = await saveItem(db, "owner", ws.id, makeSkill(0))
  const beforeRev = (await db.select({ revision: everyplaceWorkspaces.revision }).from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.id, ws.id)))[0]!.revision

  const res = await saveItemsBatch(db, "owner", ws.id, {
    items: [
      makeSkill(0),
      { id: existing.id, version: 99, kind: "skill", name: existing.name, body: "stale" },
    ],
  })
  assert.equal(res.revision, undefined)
  assert.equal(res.results.every(r => !r.ok), true)

  const afterRev = (await db.select({ revision: everyplaceWorkspaces.revision }).from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.id, ws.id)))[0]!.revision
  assert.equal(afterRev, beforeRev)
  await assertHistoryUsageExact(db, ws.id)
})

test("profile mismatch (409) and stranger (404) reject the entire batch with zero writes", async () => {
  const { db } = trackedD1()
  const [personal, work] = await privateWorkspaces(db, "owner")
  assert.ok(personal && work)

  // Top-level profile mismatch -> 409, 0 writes
  await assert.rejects(
    saveItemsBatch(db, "owner", personal.id, { profile: "Work", items: [makeSkill(1), makeSkill(2)] }),
    { status: 409 },
  )
  // Per-item profile mismatch -> 409, 0 writes (even when first item has no profile!)
  await assert.rejects(
    saveItemsBatch(db, "owner", personal.id, { items: [makeSkill(1), makeSkill(2, { profile: "Work" })] }),
    { status: 409 },
  )
  // Stranger -> 404, 0 writes (even when profile also mismatches!)
  await assert.rejects(
    saveItemsBatch(db, "stranger", personal.id, { profile: "Work", items: [makeSkill(1)] }),
    { status: 404 },
  )

  const detail = await getWorkspace(db, "owner", personal.id)
  assert.equal(detail.items.length, 0)
  assert.equal(detail.revision, 0)
  assert.equal((await db.select().from(history).where(eq(history.workspaceId, personal.id))).length, 0)

  // Matching profile succeeds
  const ok = await saveItemsBatch(db, "owner", work.id, { profile: "Work", items: [makeSkill(1, { profile: "Work" })] })
  assert.equal(ok.results[0]!.ok, true)
})

test("instruction creates run keepInstructionsOff across batches and safely skip conflicting instruction creates", async () => {
  const { db, rawDb } = trackedD1()
  const ws = await createWorkspace(db, "owner", "Personal")
  const { machineId, token } = await pairComputer(rawDb, "owner", ws.id, "Laptop")
  await deviceSyncFromToken(db, `Bearer ${token}`, { applied: -1, since: -1, agentFiles: [] })

  // Create initial instruction and turn it off for codex on Laptop (so codex has ALL shared instructions off).
  const first = await saveItem(db, "owner", ws.id, { kind: "instruction", name: "base.md", body: "Base" })
  await setSkillTarget(db, "owner", ws.id, machineId, { itemId: first.id, agent: "codex", enabled: false })

  // Batch creates:
  // [0] duplicate "base.md" -> 409 (must NOT cause FK error in keepInstructionsOff!)
  // [1] new "second.md" -> ok, codex must stay excluded
  // [2] new "third.md" -> ok, codex must stay excluded (sees second.md's exclusion too!)
  // [3] machineId instruction -> 400 isolated
  const res = await saveItemsBatch(db, "owner", ws.id, {
    items: [
      { kind: "instruction", name: "base.md", body: "Dup" },
      { kind: "instruction", name: "second.md", body: "Second" },
      { kind: "instruction", name: "third.md", body: "Third" },
      { kind: "instruction", name: "per-computer.md", body: "Local", machineId },
    ],
  })

  assert.equal(res.results[0]!.ok, false)
  assert.equal(res.results[1]!.ok, true)
  assert.equal(res.results[2]!.ok, true)
  assert.deepEqual(res.results[3], { ok: false, status: 400, message: "Computer-specific instructions must be saved individually." })

  if (res.results[1]!.ok && res.results[2]!.ok) {
    for (const created of [res.results[1]!.item, res.results[2]!.item]) {
      const exclusions = await db
        .select({ agent: skillExclusions.agent })
        .from(skillExclusions)
        .where(and(eq(skillExclusions.machineId, machineId), eq(skillExclusions.itemId, created.id)))
      assert.deepEqual(exclusions.map(e => e.agent), ["codex"], `keepInstructionsOff must exclude codex for ${created.name}`)
    }
  }
  await assertHistoryUsageExact(db, ws.id)
})

/** What each instruction has off per computer and agent, by name, since ids differ between databases. */
function instructionsOff(sqlite: DatabaseSync) {
  return sqlite.prepare(`SELECT items.name, machines.name AS computer, agent, enabled, automatic FROM skill_exclusions
    JOIN items ON items.id = item_id JOIN machines ON machines.id = machine_id ORDER BY 1, 2, 3`).all()
    .map(row => Object.values(row).join(" "))
}

/** Saves the same entries through the batch and one at a time, and checks both leave the same exclusions. */
async function batchLikeSingles(
  seed: (db: Db, workspaceId: string, machineIds: string[]) => Promise<Record<string, Item>>,
  entries: (seeded: Record<string, Item>) => ItemInput[],
) {
  const run = async (batched: boolean) => {
    const env = trackedD1()
    const ws = await createWorkspace(env.db, "owner", "Personal")
    const machineIds: string[] = []
    for (const name of ["Desktop", "Laptop"]) {
      const { machineId, token } = await pairComputer(env.rawDb, "owner", ws.id, name)
      await deviceSyncFromToken(env.db, `Bearer ${token}`, { applied: -1, since: -1, agentFiles: [] })
      machineIds.push(machineId)
    }
    const items = entries(await seed(env.db, ws.id, machineIds))
    env.reset()
    const saved: boolean[] = []
    if (batched) {
      saved.push(...(await saveItemsBatch(env.db, "owner", ws.id, { items })).results.map(result => result.ok))
    } else {
      for (const item of items) saved.push(await saveItem(env.db, "owner", ws.id, item).then(() => true, () => false))
    }
    const statements = env.queries.filter(query => /^\s*insert or ignore into skill_exclusions/i.test(query.sql)).length
    await assertHistoryUsageExact(env.db, ws.id)
    return { saved, off: instructionsOff(env.sqlite), statements }
  }
  const batch = await run(true)
  const singles = await run(false)
  assert.deepEqual(batch.saved, singles.saved)
  assert.deepEqual(batch.off, singles.off)
  return batch
}

test("a run of new instructions reads what is off once per chunk", async () => {
  const batch = await batchLikeSingles(async (db, workspaceId, [desktop, laptop]) => {
    const base = await saveItem(db, "owner", workspaceId, { kind: "instruction", name: "base.md", body: "Base" })
    await setSkillTarget(db, "owner", workspaceId, desktop!, { itemId: base.id, agent: "claude", enabled: false })
    await setSkillTarget(db, "owner", workspaceId, laptop!, { itemId: base.id, agent: "codex", enabled: false })
    return {}
  }, () => Array.from({ length: 30 }, (_, i): ItemInput => ({ kind: "instruction", name: `new-${i}.md`, body: "New" })))
  assert.ok(batch.saved.every(Boolean))
  assert.equal(batch.off.length, 31 * 2)
  assert.equal(batch.statements, 2, "30 new instructions in two chunks take 2 statements, not 30")
})

test("an update between new instructions changes only what the later ones inherit", async () => {
  const batch = await batchLikeSingles(async (db, workspaceId, [desktop, laptop]) => {
    const base = await saveItem(db, "owner", workspaceId, { kind: "instruction", name: "base.md", body: "Base" })
    const note = await saveItem(db, "owner", workspaceId, { kind: "script", name: "note.md", body: "Note" })
    await setSkillTarget(db, "owner", workspaceId, desktop!, { itemId: base.id, agent: "codex", enabled: false })
    await setSkillTarget(db, "owner", workspaceId, laptop!, { itemId: base.id, agent: "codex", enabled: false })
    return { base, note }
  }, ({ note }) => [
    { kind: "instruction", name: "before-1.md", body: "New" },
    { kind: "instruction", name: "base.md", body: "Name in use" },
    { kind: "skill", name: "between", body: "---\nname: between\ndescription: Between\n---\n" },
    { kind: "instruction", name: "before-2.md", body: "New" },
    { kind: "instruction", name: "before-2.md", body: "Name repeated in the batch" },
    // Codex now has one instruction on, so nothing created after this starts off.
    { id: note!.id, version: note!.version, kind: "instruction", name: "note.md", body: "Note" },
    { kind: "instruction", name: "after-1.md", body: "New" },
    { kind: "instruction", name: "after-2.md", body: "New" },
    // Back to a script, so Codex has every instruction off only if the two above do too.
    { id: note!.id, version: note!.version + 1, kind: "script", name: "note.md", body: "Note" },
    { kind: "instruction", name: "last.md", body: "New" },
  ])
  assert.deepEqual(batch.saved, [true, false, true, true, false, true, true, true, true, true])
  assert.deepEqual([...new Set(batch.off.map(row => row.split(" ")[0]))], ["base.md", "before-1.md", "before-2.md"])
  assert.equal(batch.statements, 3, "one statement per run of creates between updates")
})

test("new instructions inherit from instructions limited to one computer when nothing else is shared", async () => {
  const batch = await batchLikeSingles(async (db, workspaceId, [desktop]) => {
    const local = await saveItem(db, "owner", workspaceId, { kind: "instruction", name: "local.md", body: "Local", machineId: desktop! })
    await setSkillTarget(db, "owner", workspaceId, desktop!, { itemId: local.id, agent: "gemini", enabled: false })
    return {}
  }, () => [
    { kind: "instruction", name: "one.md", body: "New" },
    { kind: "instruction", name: "local.md", body: "Name in use" },
    { kind: "instruction", name: "two.md", body: "New" },
  ])
  assert.deepEqual(batch.saved, [true, false, true])
  assert.ok(batch.off.some(row => row.startsWith("one.md Desktop gemini")), batch.off.join("\n"))
  assert.ok(batch.off.some(row => row.startsWith("two.md Desktop gemini")), batch.off.join("\n"))
  assert.equal(batch.statements, 1)
})

test("empty, >200 items, oversized body, and invalid item batches are rejected with 400", async () => {
  const db = testDb()
  const ws = await createWorkspace(db, "owner", "Personal")

  // Empty batch
  assert.equal(v.safeParse(saveItemsBatchInput, { items: [] }).success, false)
  await assert.rejects(saveItemsBatch(db, "owner", ws.id, { items: [] }), { status: 400 })

  // >200 items
  const tooMany = Array.from({ length: 201 }, (_, i) => makeSkill(i))
  assert.equal(v.safeParse(saveItemsBatchInput, { items: tooMany }).success, false)
  await assert.rejects(saveItemsBatch(db, "owner", ws.id, { items: tooMany }), { status: 400 })

  // >4 MB total body
  const bigBody = "x".repeat(250 * 1024)
  const tooBig = Array.from({ length: 20 }, (_, i) => makeSkill(i, { body: bigBody }))
  assert.equal(v.safeParse(saveItemsBatchInput, { items: tooBig }).success, false)
  await assert.rejects(saveItemsBatch(db, "owner", ws.id, { items: tooBig }), { status: 400 })

  // Invalid skill name
  await assert.rejects(
    saveItemsBatch(db, "owner", ws.id, { items: [{ kind: "skill", name: "Bad Name", body: "x" }] }),
    { status: 400 },
  )

  // Also verify sequential node:sqlite fallback (no db.batch) creates, updates, and isolates conflicts cleanly.
  const first = await saveItemsBatch(db, "owner", ws.id, { items: [makeSkill(1), makeSkill(2)] })
  assert.equal(first.results.every(r => r.ok), true)
  const firstItem = first.results[0]!
  assert.equal(firstItem.ok, true)
  if (firstItem.ok) {
    const second = await saveItemsBatch(db, "owner", ws.id, {
      items: [
        { id: firstItem.item.id, version: firstItem.item.version, kind: "skill", name: firstItem.item.name, body: "v2" },
        makeSkill(2),
      ],
    })
    assert.equal(second.results[0]!.ok, true)
    assert.equal(second.results[1]!.ok, false)
  }
  await assertHistoryUsageExact(db, ws.id)
})

test("ExecutorImport uses LazyUiModal and sends 1 batch POST per <=200 items, preserving partial failures", async (t) => {
  const source = readFileSync(new URL("../app/components/everyplace/ExecutorImport.vue", import.meta.url), "utf8")
  assert.ok(source.includes("<LazyUiModal"), "ExecutorImport.vue should use LazyUiModal")
  assert.ok(!source.includes("<UiModal"), "ExecutorImport.vue should not eagerly mount UiModal")

  const { content } = compileScript(parse(source, { filename: "ExecutorImport.vue" }).descriptor, { id: "ExecutorImport.vue" })
  const { code } = transformSync(`import { computed, ref, shallowRef } from "vue";\n${content}`, { loader: "ts", format: "cjs" })

  const calls: { url: string; body: { items?: ItemInput[]; profile?: string } }[] = []
  let failIndex = -1
  let refreshCount = 0
  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  new Function("require", "module", "useToast", "$fetch", code)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "../../utils/action-prompt") return { migrationGuidePath: "/guide" }
      if (name === "@vueuse/core") return { useFileDialog: () => ({ open() {}, onChange() {} }) }
      if (name === "./CopyPrompt.vue") return { render: () => null }
      if (name === "~/utils/connection-migration") return { currentConnection: () => undefined }
      if (name === "../../../shared/items-batch") return { itemBatches }
      if (name === "~/utils/executor-import") {
        return { addImportItem, executorOrigin: () => "", ImportProfileError: class extends Error {}, importSource, importStatus, indexImportItems, legacySkillUpdate, reviewImport, reviewInventory }
      }
      return {}
    },
    mod,
    () => ({ add() {} }),
    async (url: string, opts: { body: { items?: ItemInput[]; profile?: string } }): Promise<ItemsBatchResponse> => {
      calls.push({ url, body: opts.body })
      const items = opts.body.items ?? []
      return {
        revision: items.length,
        results: items.map((item, idx) =>
          idx === failIndex
            ? { ok: false, status: 409, message: `This profile already has a ${item.kind} named ${item.name}.` }
            : { ok: true, item: { id: `it_b_${idx}`, kind: item.kind, name: item.name, body: item.body, source: item.source ?? "", version: (item.version ?? 0) + 1, updatedAt: 1 } },
        ),
      }
    },
  )

  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    setElementText() {},
    setText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  interface State {
    review: (value: unknown) => void
    save: () => Promise<void>
    rows: { index: number; name: string; status: string }[]
    selected: boolean[]
    saved: number
    failure: string
  }
  let state: State | undefined
  const app = renderer.createApp({
    setup() {
      return () => vue.h(comp, {
        workspace: { id: "ws_1", name: "Work", importProfile: "Work", items: [], machines: [] },
        onRefresh: () => { refreshCount++ },
        ref: (inst: { $?: { setupState?: State } } | null) => { state = inst?.$?.setupState },
      })
    },
  })
  app.mount({})
  t.after(() => app.unmount())

  state!.review(Array.from({ length: 5 }, (_, i) => ({
    kind: "skill",
    name: `skill-${i}`,
    body: `Body ${i}`,
    profile: "Work",
  })))
  state!.selected = Array(5).fill(true)
  failIndex = 2
  await state!.save()

  assert.equal(calls.length, 1, "ExecutorImport must issue 1 batch POST request")
  assert.equal(calls[0]!.url, "/api/workspaces/ws_1/items/batch")
  assert.equal(calls[0]!.body.profile, "Work")
  assert.equal(calls[0]!.body.items?.length, 5)
  assert.equal(state!.saved, 4)
  assert.deepEqual(state!.selected, [false, false, true, false, false], "saved rows unchecked, failed row stays selected")
  assert.match(state!.failure, /skill-2/)
  assert.match(state!.failure, /already has a skill named skill-2/)
  assert.equal(refreshCount, 1)
})

test("AddSkillForm bulk import uses POST /items/batch and preserves partial-failure reporting", async (t) => {
  const source = readFileSync(new URL("../app/components/everyplace/AddSkillForm.vue", import.meta.url), "utf8")
  const { content } = compileScript(parse(source, { filename: "AddSkillForm.vue" }).descriptor, { id: "AddSkillForm.vue" })
  const { code } = transformSync(`import { computed, ref, watch } from "vue";\n${content}`, { loader: "ts", format: "cjs" })

  const calls: { url: string; body: { items?: ItemInput[] } }[] = []
  const toasts: { title: string; color?: string }[] = []
  let failIndex = -1
  let refreshCount = 0
  const createdItems: Item[] = []

  const mod: { exports: { default?: vue.ComponentOptions } } = { exports: {} }
  new Function("require", "module", "useToast", "$fetch", code)(
    (name: string) => {
      if (name === "vue") return vue
      if (name === "./PageHeader.vue" || name === "./CopyPrompt.vue") return { render: () => null }
      if (name === "@vueuse/core") return { useFileDialog: () => ({ open() {}, onChange() {} }) }
      if (name === "../../../shared/item-rules") return { SKILL_NAME: /^[a-z0-9]+(-[a-z0-9]+)*$/ }
      if (name === "../../../shared/skill-fields") return { skillFields: () => ({ name: "", description: "" }) }
      if (name === "../../../shared/items-batch") return { itemBatches }
      if (name === "../../../shared/skill-import") return { skillName: () => "x", skillSlug: (s: string) => s }
      return {}
    },
    mod,
    () => ({ add(entry: { title: string; color?: string }) { toasts.push(entry) } }),
    async (url: string, opts: { body: { items?: ItemInput[] } }): Promise<ItemsBatchResponse> => {
      calls.push({ url, body: opts.body })
      const items = opts.body.items ?? []
      return {
        revision: items.length,
        results: items.map((item, idx) =>
          idx === failIndex
            ? { ok: false, status: 409, message: "conflict" }
            : { ok: true, item: { id: item.id ?? `it_s_${idx}`, kind: item.kind, name: item.name, body: item.body, source: item.source ?? "", version: (item.version ?? 0) + 1, updatedAt: 1 } },
        ),
      }
    },
  )

  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    setElementText() {},
    setText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const comp: vue.ComponentOptions = { ...mod.exports.default, render: () => null }
  interface FormState {
    way: string
    candidates: { name: string; body: string; source: string; selected: boolean }[]
    save: () => Promise<void>
  }
  let state: FormState | undefined
  const app = renderer.createApp({
    setup() {
      return () => vue.h(comp, {
        workspace: {
          id: "ws_2",
          name: "Personal",
          importProfile: "Personal",
          items: [{ id: "it_existing", kind: "skill", name: "skill-0", body: "old", source: "", version: 3, updatedAt: 1 }],
          machines: [],
        },
        onRefresh: () => { refreshCount++ },
        onCreated: (item: Item) => { createdItems.push(item) },
        ref: (inst: { $?: { setupState?: FormState } } | null) => { state = inst?.$?.setupState },
      })
    },
  })
  app.mount({})
  t.after(() => app.unmount())

  // Bulk import with 1 replacement + 2 new skills, 1 failure
  state!.way = "import"
  await vue.nextTick()
  state!.candidates = [
    { name: "skill-0", body: "updated", source: "github:a/b", selected: true },
    { name: "skill-1", body: "new 1", source: "github:a/b", selected: true },
    { name: "skill-2", body: "new 2", source: "github:a/b", selected: true },
  ]
  failIndex = 1
  await state!.save()

  assert.equal(calls.length, 1, "AddSkillForm must issue 1 batch POST request")
  assert.equal(calls[0]!.url, "/api/workspaces/ws_2/items/batch")
  assert.equal(calls[0]!.body.items?.length, 3)
  assert.equal(calls[0]!.body.items?.[0]?.id, "it_existing")
  assert.equal(calls[0]!.body.items?.[0]?.version, 3)
  assert.equal(refreshCount, 1)
  assert.equal(createdItems.length, 0, "must not emit created when a skill failed")
  assert.equal(toasts[0]?.title, "1 of 3 didn't save")
  assert.equal(toasts[0]?.color, "error")
  assert.deepEqual(state!.candidates.map(c => c.selected), [false, true, false])

  // Full success emits created with last item
  failIndex = -1
  state!.candidates = [
    { name: "skill-3", body: "new 3", source: "github:a/b", selected: true },
    { name: "skill-4", body: "new 4", source: "github:a/b", selected: true },
  ]
  await state!.save()
  assert.equal(calls.length, 2)
  assert.equal(createdItems.length, 1)
  assert.equal(createdItems[0]?.name, "skill-4")
  assert.equal(toasts[1]?.title, "Added 2 skills")

  calls.length = 0
  state!.candidates = Array.from({ length: 25 }, (_, i) => ({
    name: `multi-${i}`, body: "漢".repeat(80_000), source: "upload", selected: true,
  }))
  await state!.save()
  assert.deepEqual(calls.map(call => call.body.items?.length), [21, 4])
  for (const call of calls) assert.ok(Buffer.byteLength(JSON.stringify(call.body)) <= 5 * 1024 * 1024)
})
