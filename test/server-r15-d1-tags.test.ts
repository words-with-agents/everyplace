import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { readdirSync, readFileSync } from "node:fs"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import * as v from "valibot"
import { everyplaceMachines, webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import { history, historyUsage } from "../server/databases/default/history.ts"
import { saveActionsFromToken, workspaceActions } from "../server/utils/actions.ts"
import { reportTailscaleFromToken } from "../server/utils/device-inline.ts"
import { createWorkspace, deviceSyncFromToken, getWorkspaceLogoResponse, getWorkspaceWithInventory, initializeWorkspaces, machineFromToken, removeMachine, requestDoctor, restrictToSkillsFromToken, setDiscovery, updateMachine, updateWorkspace, workspaceLogoUrl, type Db } from "../server/utils/everyplace.ts"
import { historyId, HistoryQuery, workspaceHistoryResponse } from "../server/utils/history.ts"
import { deviceLimitations, deviceLimitationsResponse, fleetLimitationsResponse, LIMITATIONS_CACHE_CONTROL, saveLimitationsFromToken } from "../server/utils/limitations.ts"
import { workspaceIndex, workspaceIndexWithWorkspace } from "../server/utils/organizations.ts"
import { createTask, listTasksResponse, runTask, TaskBody, TaskUpdate, updateTask } from "../server/utils/tasks.ts"
import { claimDeliveriesFromToken, createWebhook, KEEP_DELIVERIES_MS, listWebhooksResponse, reportDeliveryFromToken, rotateWebhookToken, WebhookBody } from "../server/utils/webhooks.ts"
import { applyWorkspacePoll, encodeMachineBlobs, type WorkspaceDetail, type WorkspacePoll } from "../shared/workspace.ts"
import { pairComputer, privateWorkspaces, seededDb, testDb, byId } from "./helpers.ts"

const MIGRATION_ROOT = new URL("../server/databases/default/migrations/", import.meta.url)

const PNG_1_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)

const PNG_2_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const PNG_2_DATA_URL = `data:image/png;base64,${PNG_2_BYTES.toString("base64")}`

const LARGE_PNG_BYTES = Buffer.concat([PNG_1_BYTES, Buffer.alloc(32_000, 0x42)])
const LARGE_PNG_DATA_URL = `data:image/png;base64,${LARGE_PNG_BYTES.toString("base64")}`

const SAMPLE_SETUP = {
  cores: 8,
  memoryTotal: 16_000_000_000,
  skills: {
    claude: { everyplace: 3, elsewhere: 1 },
    codex: { everyplace: 2, elsewhere: 0 },
    antigravity: { everyplace: 1, elsewhere: 0 },
  },
  routing: { claude: "default" as const, codex: "default" as const },
}

function isSqlValue(value: unknown): value is SQLInputValue {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array
}

function getSqlite(db: Db): DatabaseSync {
  const client = Reflect.get(db, "$client")
  if (!client || typeof client !== "object" || !("prepare" in client)) {
    throw new Error("Expected node:sqlite client on testDb")
  }
  return client
}

function trackedD1(existingBase?: Db) {
  const baseDb = existingBase ?? testDb()
  const sqlite = getSqlite(baseDb)
  let rpcs = 0
  let statements = 0
  let returnedBytes = 0
  const queries: { sql: string; params: SQLInputValue[]; rows: number; bytes: number }[] = []

  const toSqlParams = (params: readonly unknown[]): SQLInputValue[] =>
    params.map(param => {
      if (typeof param === "boolean") return param ? 1 : 0
      if (isSqlValue(param)) return param
      throw new Error(`Unsupported SQL param: ${typeof param}`)
    })

  const measureBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8")

  const runStmt = (sqlText: string, params: SQLInputValue[], mode: "all" | "raw" | "run" | "first") => {
    statements++
    const prepared = sqlite.prepare(sqlText)
    if (mode === "all") {
      const names = prepared.columns().map(c => c.name)
      assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], `Duplicate D1 column names in: ${sqlText}`)
      const results = prepared.all(...params)
      const bytes = measureBytes(results)
      returnedBytes += bytes
      queries.push({ sql: sqlText, params, rows: results.length, bytes })
      return { results, success: true, meta: {} }
    }
    if (mode === "raw") {
      prepared.setReturnArrays(true)
      const results = prepared.all(...params)
      const bytes = measureBytes(results)
      returnedBytes += bytes
      queries.push({ sql: sqlText, params, rows: results.length, bytes })
      return results
    }
    if (mode === "first") {
      const result = prepared.get(...params) ?? null
      const bytes = measureBytes(result)
      returnedBytes += bytes
      queries.push({ sql: sqlText, params, rows: result ? 1 : 0, bytes })
      return result
    }
    prepared.run(...params)
    queries.push({ sql: sqlText, params, rows: 0, bytes: 0 })
    return { results: [], success: true, meta: {} }
  }

  const makeStatement = (sqlText: string, params: SQLInputValue[] = []) => ({
    sql: sqlText,
    params,
    bind(...bound: unknown[]) {
      return makeStatement(sqlText, toSqlParams(bound))
    },
    async all() {
      rpcs++
      return runStmt(sqlText, params, "all")
    },
    async raw() {
      rpcs++
      return runStmt(sqlText, params, "raw")
    },
    async run() {
      rpcs++
      return runStmt(sqlText, params, "run")
    },
    async first() {
      rpcs++
      return runStmt(sqlText, params, "first")
    },
  })

  const client = {
    prepare(sqlText: string) {
      return makeStatement(sqlText)
    },
    async batch(items: readonly ReturnType<typeof makeStatement>[]) {
      rpcs++
      return items.map(item => {
        const prepared = sqlite.prepare(item.sql)
        const hasColumns = prepared.columns().length > 0
        return runStmt(item.sql, item.params, hasColumns ? "all" : "run")
      })
    },
  }

  const d1Client: Parameters<typeof drizzleD1>[0] = Object.assign(client, {
    async exec(sqlText: string) {
      sqlite.exec(sqlText)
      return { count: 1, duration: 0 }
    },
    async dump() {
      return new ArrayBuffer(0)
    },
    withSession() {
      throw new Error("Sessions unused in test")
    },
  })
  const d1: Db = drizzleD1(d1Client)

  return {
    baseDb,
    d1,
    sqlite,
    queries,
    get rpcs() { return rpcs },
    get statements() { return statements },
    get returnedBytes() { return returnedBytes },
    reset() {
      rpcs = 0
      statements = 0
      returnedBytes = 0
      queries.length = 0
    },
    explain(sqlText: string, params: SQLInputValue[] = []) {
      return sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params).map(r => String(r.detail))
    },
  }
}

function findR15Migration(): string {
  const dirs = readdirSync(MIGRATION_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
  const found = dirs.find(name => name.endsWith("_d1_tags_row_version_and_actions_idx"))
  assert.ok(found, "Expected *_d1_tags_row_version_and_actions_idx migration")
  return found
}

// ---------------------------------------------------------------------------
// 0. Migration upgrade & idempotency
// ---------------------------------------------------------------------------

test("r15 migration upgrades pre-migration DB cleanly, resets machines.blob_tag, and has idempotent indexes/triggers", async () => {
  const migrationDir = findR15Migration()
  const dirs = readdirSync(MIGRATION_ROOT, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
  const manifestRaw: unknown = JSON.parse(readFileSync(new URL("d1-migrations.json", MIGRATION_ROOT), "utf8"))
  assert.ok(manifestRaw && typeof manifestRaw === "object" && !Array.isArray(manifestRaw))
  const manifest = Object.entries(manifestRaw)
  assert.deepEqual(manifest.map(([dir]) => dir), dirs)
  manifest.forEach(([, filename], index) => {
    assert.ok(String(filename).startsWith(`${String(index).padStart(4, "0")}_`))
  })

  const { db, migrate } = seededDb(migrationDir)
  const sqlite = db.$client
  const ws = await createWorkspace(db, "owner", "Legacy")
  sqlite.prepare("UPDATE workspaces SET logo = ? WHERE id = ?").run(LARGE_PNG_DATA_URL, ws.id)
  sqlite.prepare(`
    INSERT INTO machines (id, workspace_id, name, token_hash, last_seen, blob_tag, created_at)
    VALUES ('mc_legacy1', ?, 'OldBox', 'tok_legacy', 1, 'mQH0o01PX-X8', 1)
  `).run(ws.id)
  sqlite.prepare(`
    INSERT INTO webhooks (id, workspace_id, name, token_hash, enabled, prompt, provider, model, options, project, filters, max_per_hour, max_age_seconds, created_at)
    VALUES ('wh_legacy1', ?, 'OldHook', 'wh_tok_legacy', 1, 'Old prompt', 'claudeAgent', 'claude-sonnet-5-5', '{}', 'app', '[]', 20, 3600, 1)
  `).run(ws.id)

  migrate()

  // Re-running non-ALTER statements is idempotent.
  const migrationSql = readFileSync(new URL(`${migrationDir}/migration.sql`, MIGRATION_ROOT), "utf8")
  const repeatable = migrationSql
    .split("--> statement-breakpoint")
    .map(s => s.trim())
    .filter(s => !s.includes("ALTER TABLE") && !s.startsWith("UPDATE "))
  assert.ok(repeatable.length >= 6)
  sqlite.exec(repeatable.join(";\n"))

  // Pre-existing machine's blob_tag was reset to NULL so it recomputes its 4-field digest cleanly.
  assert.equal(sqlite.prepare("SELECT blob_tag FROM machines WHERE id = 'mc_legacy1'").get()?.blob_tag, null)
  // Pre-existing workspace starts with logo_tag = NULL and backfills lazily on first read.
  assert.equal(sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws.id)?.logo_tag, null)
  // Pre-existing webhook starts with row_version = 1.
  assert.equal(sqlite.prepare("SELECT row_version FROM webhooks WHERE id = 'wh_legacy1'").get()?.row_version, 1)

  const index = await workspaceIndex(db, "owner", null)
  const legacyLogo = index.workspaces.find(w => w.id === ws.id)?.logo
  assert.ok(legacyLogo?.startsWith(`/api/workspaces/${ws.id}/logo?v=`))
  const backfilledTag = sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws.id)?.logo_tag
  assert.equal(typeof backfilledTag, "string")
  assert.equal(String(backfilledTag).length, 12)
})

// ---------------------------------------------------------------------------
// 1. History 304 multi-type area covering index
// ---------------------------------------------------------------------------

test("history.get 304 on multi-type area=config uses covering history_type_idx UNION ALL with zero workspace-index scan", async () => {
  const env = trackedD1()
  const [ws] = await initializeWorkspaces(env.baseDb, "owner")
  const workspaceId = ws!.id

  // Seed 200 non-config noise rows + 5 config rows to confirm 304 never touches workspace index.
  const noise = await Promise.all(Array.from({ length: 200 }, async (_, i) => ({
    id: await historyId(10_000 + i * 10, `noise-${i}`),
    workspaceId,
    at: 10_000 + i * 10,
    type: "teleproxy.hourly",
    v: 1,
    subject: "account:a",
    label: "Noise",
    actor: "system",
    machineId: "mc_1",
    data: { hour: i, ok: 5, failed: 0, pad: "x".repeat(400) },
    bytes: 500,
  })))
  const configRows = await Promise.all([
    { at: 15_000, type: "item.created", data: { kind: "skill", version: 1 } },
    { at: 15_100, type: "models.changed", data: { target: "claude", removed: false } },
    { at: 15_200, type: "workspace.updated", data: { fields: ["name"] } },
  ].map(async (row, i) => ({
    ...row,
    id: await historyId(row.at, `cfg-${i}`),
    workspaceId,
    v: 1,
    subject: `item:${i}`,
    label: `Config ${i}`,
    actor: "owner",
    machineId: null,
    bytes: 120,
  })))
  await env.baseDb.insert(history).values([...noise, ...configRows])
  await env.baseDb.insert(historyUsage).values({ workspaceId, bytes: 100_360, rows: 203 })

  const filters = v.parse(HistoryQuery, { area: "config" })
  const first = await workspaceHistoryResponse(env.d1, "owner", workspaceId, filters, [])
  assert.equal(first.status, 200)
  assert.equal(first.body.entries.length, 3)

  env.reset()
  const second = await workspaceHistoryResponse(env.d1, "owner", workspaceId, filters, [], first.etag)
  assert.equal(second.status, 304)
  assert.equal(env.rpcs, 1)
  assert.equal(env.statements, 1)
  assert.ok(env.returnedBytes < 500, `expected tiny 304 metadata bytes, got ${env.returnedBytes}`)
  const plan = env.explain(env.queries[0]!.sql, env.queries[0]!.params)
  const historySearches = plan.filter(line => line.includes("SEARCH history "))
  assert.ok(historySearches.length >= 5)
  for (const line of historySearches) {
    assert.match(line, /USING COVERING INDEX history_type_idx/)
  }
  assert.ok(!plan.some(line => line.includes("history_workspace_idx")), plan.join(" | "))
})

// ---------------------------------------------------------------------------
// 2. tailscale & setup do not bust machines.blob_tag + deviceSyncFromToken doctor skip
// ---------------------------------------------------------------------------

test("tailscale & setup heartbeats never dirty machines.blob_tag, and deviceSyncFromToken skips completed doctor blobs", async () => {
  const env = trackedD1()
  const ws = await createWorkspace(env.baseDb, "owner", "Fleet")
  const box = await pairComputer(env.baseDb, "owner", ws.id, "Studio")
  const auth = `Bearer ${box.token}`

  // Populate large static blobs + completed doctor result (~4 KB).
  const largeDoctorResult = {
    completedAt: Date.now(),
    changed: 0,
    files: Array.from({ length: 40 }, (_, i) => ({
      agent: "claude" as const,
      path: `~/.claude/file-${i}.md`,
      status: "ok" as const,
      detail: "d".repeat(80),
    })),
  }
  await env.baseDb.update(everyplaceMachines).set({
    icon: LARGE_PNG_DATA_URL,
    setup: SAMPLE_SETUP,
    agentFiles: [{ agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, text: "a".repeat(20_000) } }],
    modelReport: { status: "applied", models: [{ slug: "gpt-6.3-astra" }] },
    doctor: { id: "dc_done1", requestedAt: 1000, result: largeDoctorResult },
  }).where(eq(everyplaceMachines.id, box.machineId))
  await setDiscovery(env.baseDb, "owner", ws.id, box.machineId, true)
  const [withDiscovery] = await env.baseDb.select({ discoveryId: everyplaceMachines.discoveryId })
    .from(everyplaceMachines).where(eq(everyplaceMachines.id, box.machineId))

  // Warm blob_tag once.
  const initial = await getWorkspaceWithInventory(env.d1, "owner", ws.id) as WorkspaceDetail
  const warmTag = initial.blobTags![0]!
  assert.equal(env.sqlite.prepare("SELECT blob_tag FROM machines WHERE id = ?").get(box.machineId)?.blob_tag, warmTag)
  const blobsParam = encodeMachineBlobs(initial.machines, initial.blobTags)!

  // 1. POST /api/device/tailscale with changing checkedAt/peers must NOT dirty blob_tag or trigger backfill.
  await reportTailscaleFromToken(env.d1, auth, {
    discoveryId: withDiscovery!.discoveryId!,
    peers: [{ id: "a".repeat(32), name: "peer-1", online: true }],
  }, 5000)
  assert.equal(env.sqlite.prepare("SELECT blob_tag FROM machines WHERE id = ?").get(box.machineId)?.blob_tag, warmTag)

  // 2. POST /api/device/sync changing setup + memoryPressure must NOT dirty blob_tag AND must skip reading the 4 KB doctor JSON!
  env.reset()
  const syncRes = await deviceSyncFromToken(env.d1, auth, {
    applied: 0,
    since: initial.revision,
    conflict: false,
    setup: { ...SAMPLE_SETUP, cores: 16 },
    memoryPressure: 42,
  })
  assert.equal(syncRes.items, null)
  assert.equal("doctorId" in syncRes, false, "completed doctor must not emit doctorId")
  assert.equal(env.rpcs, 1)
  assert.ok(env.returnedBytes < 600, `expected deviceSyncFromToken to skip 4 KB doctor blob, got ${env.returnedBytes} bytes`)
  assert.equal(env.sqlite.prepare("SELECT blob_tag FROM machines WHERE id = ?").get(box.machineId)?.blob_tag, warmTag)

  // 3. Dashboard poll after tailscale + setup updates triggers ZERO backfill UPDATEs and omits static blobs!
  env.reset()
  const poll = JSON.parse(JSON.stringify(
    await getWorkspaceWithInventory(env.d1, "owner", ws.id, null, String(initial.revision), blobsParam),
  )) as WorkspacePoll
  assert.equal(env.queries.filter(q => q.sql.startsWith("update ")).length, 0)
  assert.equal(poll.machines[0]!.icon, undefined)
  assert.equal(poll.machines[0]!.agentFiles, undefined)
  assert.equal(poll.machines[0]!.setup?.cores, 16)
  assert.equal(poll.machines[0]!.tailscale?.peers?.[0]?.name, "peer-1")
  const merged = applyWorkspacePoll(initial, poll)!
  assert.deepEqual(merged, await getWorkspaceWithInventory(env.baseDb, "owner", ws.id))

  // 4. Pending doctor (no result) IS returned by deviceSyncFromToken as doctorId, and completing it works end-to-end.
  const doc = await requestDoctor(env.baseDb, "owner", ws.id, box.machineId)
  assert.match(String(env.sqlite.prepare("SELECT blob_tag FROM machines WHERE id = ?").get(box.machineId)?.blob_tag), /^![0-9A-F]{16}$/)
  const pendingSync = await deviceSyncFromToken(env.d1, auth, { applied: 0, since: initial.revision, conflict: false })
  assert.equal(pendingSync.doctorId, doc.id)
  const completedSync = await deviceSyncFromToken(env.d1, auth, {
    applied: 0,
    since: initial.revision,
    conflict: false,
    doctor: { id: doc.id, changed: 1 },
  })
  assert.equal("doctorId" in completedSync, false)

  // 5. Editing agentFiles/icon/modelReport DOES dirty blob_tag.
  await getWorkspaceWithInventory(env.d1, "owner", ws.id)
  for (const [label, fn] of [
    ["icon", () => updateMachine(env.baseDb, "owner", ws.id, box.machineId, { icon: PNG_2_DATA_URL })],
    ["modelReport", () => env.baseDb.update(everyplaceMachines).set({ modelReport: { status: "applied", models: [] } }).where(eq(everyplaceMachines.id, box.machineId))],
    ["agentFiles", () => env.baseDb.update(everyplaceMachines).set({ agentFiles: [] }).where(eq(everyplaceMachines.id, box.machineId))],
  ] as const) {
    await fn()
    const tag = String(env.sqlite.prepare("SELECT blob_tag FROM machines WHERE id = ?").get(box.machineId)?.blob_tag)
    assert.match(tag, /^![0-9A-F]{16}$/, `${label}: expected dirty sentinel`)
    await getWorkspaceWithInventory(env.d1, "owner", ws.id)
  }
})

// ---------------------------------------------------------------------------
// 3. Zero-blob-read 304 for tasks.get & webhooks.get + bounded dueTaskStatements delete
// ---------------------------------------------------------------------------

test("tasks.get & webhooks.get 304 use partial covering indexes, read 0 prompt bytes, and invalidate on edits/FK/runs", async () => {
  const env = trackedD1()
  const [ws] = await privateWorkspaces(env.baseDb, "owner")
  const workspaceId = ws!.id
  const laptop = await machineFromToken(env.baseDb, "Bearer " + (await pairComputer(env.baseDb, "owner", workspaceId, "Laptop")).token)
  const t0 = Date.parse("2026-06-01T10:00:00Z")
  const bigPrompt = "P".repeat(40_000)

  const task = await createTask(env.baseDb, "owner", v.parse(TaskBody, {
    id: workspaceId,
    name: "Big Task",
    prompt: bigPrompt,
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: laptop.id,
    schedule: { every: "hour", timeZone: "UTC" },
  }), t0)

  const hookCreated = await createWebhook(env.baseDb, "owner", v.parse(WebhookBody, {
    id: workspaceId,
    name: "Big Hook",
    prompt: bigPrompt,
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: laptop.id,
  }))
  const hookId = hookCreated.id

  // Tasks: 200 -> 304 uses COVERING INDEX webhooks_workspace_tasks_meta_idx and reads 0 prompt bytes!
  const task200 = await listTasksResponse(env.d1, "owner", workspaceId)
  assert.equal(task200.status, 200)
  assert.equal("rowVersion" in task200.body.tasks[0]!, false, "rowVersion must stay internal")

  env.reset()
  const task304 = await listTasksResponse(env.d1, "owner", workspaceId, task200.etag)
  assert.equal(task304.status, 304)
  assert.equal(env.rpcs, 1)
  assert.ok(env.returnedBytes < 600, `expected zero prompt bytes on tasks 304, got ${env.returnedBytes}`)
  const taskMetaQuery = env.queries.find(q => q.sql.includes('"row_version"'))!
  assert.ok(taskMetaQuery)
  assert.ok(!taskMetaQuery.sql.includes('"prompt"'))
  const taskPlan = env.explain(taskMetaQuery.sql, taskMetaQuery.params).join(" | ")
  assert.match(taskPlan, /USING (?:COVERING )?INDEX webhooks_workspace_tasks_meta_idx/, taskPlan)
  assert.doesNotMatch(taskPlan, /TEMP B-TREE/, taskPlan)
  const taskBytecode = env.sqlite.prepare(`EXPLAIN ${taskMetaQuery.sql}`).all(...taskMetaQuery.params)
  assert.ok(!taskBytecode.some(op => op.opcode === "Column" && op.p1 === 0), "tasks 304 must never read columns from webhooks table heap")

  // Webhooks: 200 -> 304 uses partial index webhooks_workspace_hooks_meta_idx and reads 0 prompt bytes!
  const hook200 = await listWebhooksResponse(env.d1, "owner", workspaceId)
  assert.equal(hook200.status, 200)
  assert.equal("rowVersion" in hook200.body.webhooks[0]!, false, "rowVersion must stay internal")

  env.reset()
  const hook304 = await listWebhooksResponse(env.d1, "owner", workspaceId, hook200.etag)
  assert.equal(hook304.status, 304)
  assert.equal(env.rpcs, 1)
  assert.ok(env.returnedBytes < 600, `expected zero prompt bytes on webhooks 304, got ${env.returnedBytes}`)
  const hookMetaQuery = env.queries.find(q => q.sql.includes('"row_version"'))!
  assert.ok(hookMetaQuery)
  assert.ok(!hookMetaQuery.sql.includes('"prompt"'))
  const hookPlan = env.explain(hookMetaQuery.sql, hookMetaQuery.params).join(" | ")
  assert.match(hookPlan, /USING (?:COVERING )?INDEX webhooks_workspace_hooks_meta_idx/, hookPlan)
  assert.doesNotMatch(hookPlan, /TEMP B-TREE/, hookPlan)
  const hookBytecode = env.sqlite.prepare(`EXPLAIN ${hookMetaQuery.sql}`).all(...hookMetaQuery.params)
  assert.ok(!hookBytecode.some(op => op.opcode === "Column" && op.p1 === 0), "webhooks 304 must never read columns from webhooks table heap")

  // Same-length prompt edit bumps row_version and invalidates both ETags.
  const editedPrompt = "Q" + "P".repeat(39_999)
  assert.equal(editedPrompt.length, bigPrompt.length)
  await updateTask(env.baseDb, "owner", v.parse(TaskUpdate, { id: workspaceId, taskId: task.id, prompt: editedPrompt }), t0 + 1000)
  assert.equal(env.sqlite.prepare("SELECT row_version FROM webhooks WHERE id = ?").get(task.id)?.row_version, 2)
  const taskAfterEdit = await listTasksResponse(env.d1, "owner", workspaceId, task200.etag)
  assert.equal(taskAfterEdit.status, 200)
  assert.equal((await listTasksResponse(env.d1, "owner", workspaceId, taskAfterEdit.etag)).status, 304)

  await env.baseDb.update(webhooks).set({ prompt: editedPrompt }).where(eq(webhooks.id, hookId))
  assert.equal(env.sqlite.prepare("SELECT row_version FROM webhooks WHERE id = ?").get(hookId)?.row_version, 2)
  const hookAfterEdit = await listWebhooksResponse(env.d1, "owner", workspaceId, hook200.etag)
  assert.equal(hookAfterEdit.status, 200)

  // Rotating webhook token (private token_hash) does NOT bump row_version.
  await rotateWebhookToken(env.baseDb, "owner", workspaceId, hookId)
  assert.equal(env.sqlite.prepare("SELECT row_version FROM webhooks WHERE id = ?").get(hookId)?.row_version, 2)
  assert.equal((await listWebhooksResponse(env.d1, "owner", workspaceId, hookAfterEdit.etag)).status, 304)

  // Run state transition invalidates task ETag.
  const run = await runTask(env.baseDb, "owner", workspaceId, task.id, t0 + 2000)
  const taskAfterRun = await listTasksResponse(env.d1, "owner", workspaceId, taskAfterEdit.etag)
  assert.equal(taskAfterRun.status, 200)
  await claimDeliveriesFromToken(env.baseDb, byId(laptop), { t3: true, claude: true, codex: true }, t0 + 3000, 1)
  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: run.id, status: "finished", runner: "claude" }, t0 + 4000)
  const taskAfterFinish = await listTasksResponse(env.d1, "owner", workspaceId, taskAfterRun.etag)
  assert.equal(taskAfterFinish.status, 200)

  // ON DELETE SET NULL machine removal increments row_version and invalidates both task and webhook ETags.
  await removeMachine(env.baseDb, "owner", workspaceId, laptop.id)
  assert.equal(env.sqlite.prepare("SELECT row_version FROM webhooks WHERE id = ?").get(task.id)?.row_version, 3)
  assert.equal(env.sqlite.prepare("SELECT row_version FROM webhooks WHERE id = ?").get(hookId)?.row_version, 3)
  assert.equal((await listTasksResponse(env.d1, "owner", workspaceId, taskAfterFinish.etag)).status, 200)
  assert.equal((await listWebhooksResponse(env.d1, "owner", workspaceId, hookAfterEdit.etag)).status, 200)
})

test("dueTaskStatements bounds expired delivery pruning to 100 rows per claim", async () => {
  const db = testDb()
  const [ws] = await privateWorkspaces(db, "owner")
  const workspaceId = ws!.id
  const box = await machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", workspaceId, "Runner")).token)
  const t0 = Date.parse("2026-06-01T10:00:00Z")
  const task = await createTask(db, "owner", v.parse(TaskBody, {
    id: workspaceId,
    name: "Hourly",
    prompt: "Run checks.",
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: box.id,
    schedule: { every: "hour", timeZone: "UTC" },
  }), t0)

  const expiredAt = t0 - KEEP_DELIVERIES_MS - 10_000
  await db.insert(webhookDeliveries).values(Array.from({ length: 150 }, (_, i) => ({
    id: `wd_exp_${String(i).padStart(3, "0")}`,
    webhookId: task.id,
    at: expiredAt - i * 1000,
    outcome: "accepted" as const,
    state: "finished" as const,
  })))

  // Trigger due task run after nextRunAt: deletes 100 expired rows (leaving 50 expired + 1 newly queued = 51).
  const dueAt = task.nextRunAt! + 1000
  await claimDeliveriesFromToken(db, byId(box), { t3: true, claude: true, codex: true }, dueAt, 1)
  const afterFirst = await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, task.id))
  assert.equal(afterFirst.length, 51)
})

// ---------------------------------------------------------------------------
// 4. workspaces.logo_tag zero-blob-read on GET /api/workspaces & logo.get 304
// ---------------------------------------------------------------------------

test("workspaces.logo_tag skips logo blobs on warm GET /api/workspaces and logo.get 304, backfills legacy rows, and rotates via trigger", async () => {
  const env = trackedD1()
  const ws1 = await createWorkspace(env.baseDb, "owner", "Brand")
  const ws2 = await createWorkspace(env.baseDb, "owner", "Legacy")
  const wsEmpty = await createWorkspace(env.baseDb, "owner", "Plain")

  // updateWorkspace sets logo_tag eagerly.
  await updateWorkspace(env.baseDb, "owner", ws1.id, { name: "Brand", logo: LARGE_PNG_DATA_URL })
  const eagerTag = String(env.sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws1.id)?.logo_tag)
  assert.equal(eagerTag.length, 12)
  assert.ok(!eagerTag.startsWith("!"))

  // History event records only ["name", "logo"], never internal "logoTag".
  const histRows = await env.baseDb.select({ data: history.data }).from(history).where(eq(history.workspaceId, ws1.id))
  assert.deepEqual(histRows[0]?.data, { fields: ["name", "logo"] })

  // Legacy row: logo populated via raw SQL before logo_tag was backfilled.
  env.sqlite.prepare("UPDATE workspaces SET logo = ?, logo_tag = NULL WHERE id = ?").run(LARGE_PNG_DATA_URL, ws2.id)

  // First workspaceIndex reads ws2 logo to backfill lazily, while skipping ws1 logo!
  env.reset()
  const idx1 = await workspaceIndex(env.d1, "owner", null)
  assert.equal(idx1.workspaces.find(w => w.id === ws1.id)?.logo, workspaceLogoUrl(ws1.id, eagerTag))
  assert.equal(idx1.workspaces.find(w => w.id === ws2.id)?.logo, workspaceLogoUrl(ws2.id, eagerTag))
  assert.equal(idx1.workspaces.find(w => w.id === wsEmpty.id)?.logo, null)
  assert.equal(env.sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws2.id)?.logo_tag, eagerTag)

  // Warm GET /api/workspaces (both workspaceIndex and workspaceIndexWithWorkspace) reads ZERO logo bytes!
  env.reset()
  const idxWarm = await workspaceIndex(env.d1, "owner", null)
  assert.equal(idxWarm.workspaces.find(w => w.id === ws1.id)?.logo, workspaceLogoUrl(ws1.id, eagerTag))
  assert.ok(env.returnedBytes < 600, `expected 0 logo bytes on warm workspaceIndex, got ${env.returnedBytes}`)
  assert.equal(env.queries.filter(q => q.sql.startsWith("update ")).length, 0)

  env.reset()
  const bundled = await workspaceIndexWithWorkspace(env.d1, "owner", null, ws1.id, "paths")
  assert.equal(bundled.workspaces.find(w => w.id === ws1.id)?.logo, workspaceLogoUrl(ws1.id, eagerTag))
  assert.ok(env.returnedBytes < 2_500, `expected warm workspaceIndexWithWorkspace to skip 64 KB of logos, got ${env.returnedBytes}`)

  // logo.get 304 skips the 32 KB logo blob in SQL for exact, weak, comma-list, and wildcard If-None-Match!
  for (const inm of [`"${eagerTag}"`, `W/"${eagerTag}"`, `"other", "${eagerTag}"`, "*"]) {
    env.reset()
    const res304 = await getWorkspaceLogoResponse(env.d1, "owner", ws1.id, { version: eagerTag, ifNoneMatch: inm })
    assert.equal(res304.status, 304)
    assert.equal(res304.headers.get("etag"), `"${eagerTag}"`)
    assert.equal(res304.headers.get("cache-control"), "private, max-age=31536000, immutable")
    assert.equal(env.rpcs, 1)
    assert.ok(env.returnedBytes < 300, `logo.get 304 (${inm}) must skip 32 KB PNG in SQL, got ${env.returnedBytes}`)
  }

  // Stranger, unknown workspace, and logo-less workspace still return 404 even with If-None-Match: *!
  await assert.rejects(getWorkspaceLogoResponse(env.d1, "stranger", ws1.id, { ifNoneMatch: "*" }), { status: 404 })
  await assert.rejects(getWorkspaceLogoResponse(env.d1, "owner", "ws_missing000", { ifNoneMatch: "*" }), { status: 404 })
  await assert.rejects(getWorkspaceLogoResponse(env.d1, "owner", wsEmpty.id, { ifNoneMatch: "*" }), { status: 404 })

  // Direct SQL logo update fires workspaces_logo_tag_dirty trigger -> next logo.get serves fresh PNG & backfills.
  env.sqlite.prepare("UPDATE workspaces SET logo = ? WHERE id = ?").run(PNG_2_DATA_URL, ws1.id)
  const dirtyTag = String(env.sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws1.id)?.logo_tag)
  assert.match(dirtyTag, /^![0-9A-F]{16}$/)
  const freshRes = await getWorkspaceLogoResponse(env.d1, "owner", ws1.id, { version: eagerTag, ifNoneMatch: `"${eagerTag}"` })
  assert.equal(freshRes.status, 200)
  assert.deepEqual(Buffer.from(await freshRes.arrayBuffer()), PNG_2_BYTES)
  const newTag = String(env.sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws1.id)?.logo_tag)
  assert.equal(newTag.length, 12)
  assert.notEqual(newTag, eagerTag)

  // Clearing logo via updateWorkspace clears logo_tag to NULL.
  await updateWorkspace(env.baseDb, "owner", ws1.id, { logo: null })
  assert.equal(env.sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(ws1.id)?.logo_tag, null)
  await assert.rejects(getWorkspaceLogoResponse(env.d1, "owner", ws1.id, { ifNoneMatch: "*" }), { status: 404 })
})

// ---------------------------------------------------------------------------
// 5. GET /api/device/limitations ETag/304 + machineId SQL pushdown
// ---------------------------------------------------------------------------

test("deviceLimitationsResponse ETag/304 skips day blobs, enforces 401/403/400 before 304, and pushes machineId into SQL on both endpoints", async () => {
  const env = trackedD1()
  const [ws, otherWs] = await privateWorkspaces(env.baseDb, "owner")
  const workspaceId = ws!.id
  const now = Date.parse("2026-12-10T12:00Z")
  const day = "2026-12-10"

  const boxes = []
  for (let i = 0; i < 6; i++) boxes.push(await pairComputer(env.baseDb, "owner", workspaceId, `Box-${i}`))
  const silent = await pairComputer(env.baseDb, "owner", workspaceId, "Silent")
  const skillsOnly = await pairComputer(env.baseDb, "owner", workspaceId, "SkillsOnly", true)
  const otherBox = await pairComputer(env.baseDb, "owner", otherWs!.id, "Other")

  // Seed 200 distinct limitation rows (~20 KB) per reporting machine (6 machines = ~120 KB total!).
  const bigRows = (prefix: string) => Array.from({ length: 200 }, (_, i) => ({
    server: `${prefix}-srv-${i % 10}`,
    tool: `tool-${i}`,
    feedback_type: "issue" as const,
    reports: 2,
    completed: 1,
    blocked: 1,
  }))
  for (let i = 0; i < 6; i++) {
    await saveLimitationsFromToken(env.baseDb, byId(boxes[i]!.machineId), {
      day, updatedAt: now - (6 - i) * 1000, limitations: { version: 1, rows: bigRows(`b${i}`) },
    }, now)
  }

  const auth = `Bearer ${boxes[0]!.token}`
  assert.equal(LIMITATIONS_CACHE_CONTROL, "private, no-cache")

  // 1. Unconditional 200 matches deviceLimitations and returns strong/weak ETag.
  env.reset()
  const first200 = await deviceLimitationsResponse(env.d1, auth, { days: 7 }, null, now)
  assert.equal(first200.status, 200)
  const fullBytes = env.returnedBytes
  assert.equal(env.rpcs, 1)
  assert.deepEqual(first200.body, await deviceLimitations(env.baseDb, auth, { days: 7 }, now))
  assert.equal(first200.body.machines.length, 7)

  // 2. Conditional 304 runs in 1 D1 RPC and skips ALL ~120 KB of limitation_days.rows blobs!
  env.reset()
  const hit304 = await deviceLimitationsResponse(env.d1, auth, { days: 7 }, first200.etag, now)
  assert.equal(hit304.status, 304)
  assert.equal(hit304.etag, first200.etag)
  assert.equal(env.rpcs, 1)
  assert.ok(env.returnedBytes * 50 < fullBytes, `expected >50x byte reduction on 304, got ${env.returnedBytes} vs ${fullBytes}`)
  assert.ok(!env.queries.some(q => q.sql.includes('"rows"')), "304 must not read limitation_days.rows")

  // 3. Precedence: 401, 403, and 400 MUST happen BEFORE 304, even with If-None-Match: *!
  await assert.rejects(deviceLimitationsResponse(env.d1, "Bearer lo_invalid_token_1234567890", { days: 7 }, "*", now), { status: 401 })
  await assert.rejects(deviceLimitationsResponse(env.d1, `Bearer ${skillsOnly.token}`, { days: 7 }, "*", now), { status: 403 })
  await assert.rejects(deviceLimitationsResponse(env.d1, auth, { days: 7, machineId: otherBox.machineId }, "*", now), { status: 400 })
  await assert.rejects(deviceLimitationsResponse(env.d1, auth, { days: 7, machineId: skillsOnly.machineId }, "*", now), { status: 400 })

  // 4. machineId SQL pushdown on BOTH deviceLimitationsResponse and fleetLimitationsResponse:
  //    reads ONLY the selected machine's day rows (~6x fewer bytes) while returning ALL 7 machines with exact reporting flags!
  env.reset()
  const devFiltered = await deviceLimitationsResponse(env.d1, auth, { days: 7, machineId: boxes[0]!.machineId }, null, now)
  assert.equal(devFiltered.status, 200)
  const devFilteredBytes = env.returnedBytes
  assert.ok(devFilteredBytes * 4 < fullBytes, `expected >4x reduction with machineId pushdown, got ${devFilteredBytes} vs ${fullBytes}`)
  assert.equal(devFiltered.body.machines.length, 7)
  assert.equal(devFiltered.body.machines.find(m => m.id === boxes[0]!.machineId)?.reporting, true)
  assert.equal(devFiltered.body.machines.find(m => m.id === boxes[1]!.machineId)?.reporting, true)
  assert.equal(devFiltered.body.machines.find(m => m.id === silent.machineId)?.reporting, false)
  assert.equal(devFiltered.body.coverage.expectedMachines, 1)
  assert.equal(devFiltered.body.coverage.reportingMachines, 1)

  // Conditional 304 matches filtered ETag.
  env.reset()
  assert.equal((await deviceLimitationsResponse(env.d1, auth, { days: 7, machineId: boxes[0]!.machineId }, devFiltered.etag, now)).status, 304)
  assert.equal(env.rpcs, 1)

  // Updating another already-reporting machine (boxes[1]) keeps boxes[0]'s filtered ETag valid (304)!
  await saveLimitationsFromToken(env.baseDb, byId(boxes[1]!.machineId), {
    day, updatedAt: now + 1000, limitations: { version: 1, rows: bigRows("b1-new") },
  }, now + 1000)
  assert.equal((await deviceLimitationsResponse(env.d1, auth, { days: 7, machineId: boxes[0]!.machineId }, devFiltered.etag, now + 1000)).status, 304)

  // When silent starts reporting (reporting: false -> true), filtered ETag MUST invalidate so machines[].reporting stays fresh!
  await saveLimitationsFromToken(env.baseDb, byId(silent.machineId), {
    day, updatedAt: now + 2000, limitations: { version: 1, rows: [] },
  }, now + 2000)
  const afterSilentReports = await deviceLimitationsResponse(env.d1, auth, { days: 7, machineId: boxes[0]!.machineId }, devFiltered.etag, now + 2000)
  assert.equal(afterSilentReports.status, 200)
  assert.equal(afterSilentReports.body.machines.find(m => m.id === silent.machineId)?.reporting, true)

  // fleetLimitationsResponse also pushes machineId into SQL with exact parity and 304 support!
  env.reset()
  const fleetFull = await fleetLimitationsResponse(env.d1, "owner", workspaceId, { days: 7 }, "console", null, now + 2000)
  assert.equal(fleetFull.status, 200)
  const fleetFullBytes = env.returnedBytes

  env.reset()
  const fleetFiltered = await fleetLimitationsResponse(env.d1, "owner", workspaceId, { days: 7, machineId: boxes[0]!.machineId }, "console", null, now + 2000)
  assert.equal(fleetFiltered.status, 200)
  assert.ok(env.returnedBytes * 4 < fleetFullBytes, `fleet machineId pushdown expected >4x reduction, got ${env.returnedBytes} vs ${fleetFullBytes}`)
  assert.deepEqual(fleetFiltered.body, afterSilentReports.body)
  assert.equal((await fleetLimitationsResponse(env.d1, "owner", workspaceId, { days: 7, machineId: boxes[0]!.machineId }, "console", fleetFiltered.etag, now + 2000)).status, 304)

  // Restricting caller to skillsOnly or removing caller returns 403/401 even with matching ETag.
  await restrictToSkillsFromToken(env.baseDb, byId(boxes[0]!.machineId))
  await assert.rejects(deviceLimitationsResponse(env.d1, auth, { days: 7 }, first200.etag, now + 2000), { status: 403 })
  await removeMachine(env.baseDb, "owner", workspaceId, boxes[0]!.machineId)
  await assert.rejects(deviceLimitationsResponse(env.d1, auth, { days: 7 }, first200.etag, now + 2000), { status: 401 })
})

// ---------------------------------------------------------------------------
// 6. computer_actions_machine_at_id_idx covering index seek
// ---------------------------------------------------------------------------

test("workspaceActions uses COVERING INDEX computer_actions_machine_at_id_idx with zero temp B-tree for id DESC", async () => {
  const env = trackedD1()
  const ws = await createWorkspace(env.baseDb, "owner", "Actions")
  const box = await pairComputer(env.baseDb, "owner", ws.id, "Laptop")
  const now = Date.parse("2026-12-20T12:00:00Z")
  const hex = (n: number) => String(n).padStart(64, "0")
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
  await saveActionsFromToken(env.baseDb, byId(box.machineId), {
    epoch: 0,
    actions: Array.from({ length: 80 }, (_, i) => ({
      id: uuid(i + 1),
      at: now - Math.floor(i / 4) * 1000,
      kind: "revive" as const,
      actor: "recovery" as const,
      subjectKind: "thread" as const,
      subject: hex(i + 1),
      outcome: "ok" as const,
    })),
  }, now)

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") env.sqlite.exec("ANALYZE")
    env.reset()
    const first = await workspaceActions(env.d1, "owner", ws.id, { limit: 20 }, now)
    assert.equal(first.actions.length, 20)
    assert.ok(first.nextCursor)
    const actionsQuery = env.queries.find(q => q.sql.includes('"computer_actions"'))!
    const plan = env.explain(actionsQuery.sql, actionsQuery.params).join(" | ")
    assert.match(plan, /COVERING INDEX computer_actions_machine_at_id_idx/, `${phase} page1: ${plan}`)
    assert.doesNotMatch(plan, /USE TEMP B-TREE FOR LAST TERM OF ORDER BY/, `${phase} page1: ${plan}`)

    env.reset()
    const second = await workspaceActions(env.d1, "owner", ws.id, { limit: 20, before: first.nextCursor }, now)
    assert.equal(second.actions.length, 20)
    const cursorQuery = env.queries.find(q => q.sql.includes('"computer_actions"'))!
    const cursorPlan = env.explain(cursorQuery.sql, cursorQuery.params).join(" | ")
    assert.match(cursorPlan, /COVERING INDEX computer_actions_machine_at_id_idx/, `${phase} page2: ${cursorPlan}`)
    assert.doesNotMatch(cursorPlan, /USE TEMP B-TREE FOR LAST TERM OF ORDER BY/, `${phase} page2: ${cursorPlan}`)
  }
})
