import assert from "node:assert/strict"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import { defineHandler } from "h3"
import * as v from "valibot"
import { user } from "../server/databases/default/auth.ts"
import { skillReleases, webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import { createWorkspace, initializeWorkspaces, machineFromToken, removeMachine, saveItem, type Db } from "../server/utils/everyplace.ts"
import { HISTORY_CACHE_CONTROL, HistoryQuery, recordHistory, workspaceHistoryPage, workspaceHistoryResponse } from "../server/utils/history.ts"
import { organizationRequest } from "../server/utils/organizations.ts"
import { releaseForToken, releaseMcpForToken } from "../server/utils/skill-access.ts"
import { peekReleaseMcpPlan, releaseMcp, releaseMcpFromData } from "../server/utils/skill-catalog.ts"
import { skillLibrary, skillTokenRequest } from "../server/utils/skill-library.ts"
import { createTask, listTasks, listTasksResponse, runTask, TaskBody, TASKS_CACHE_CONTROL, TaskUpdate, updateTask } from "../server/utils/tasks.ts"
import { claimDeliveriesFromToken, createWebhook, listWebhooks, listWebhooksResponse, reportDeliveryFromToken, setWebhookEnabled, WebhookBody, WEBHOOKS_CACHE_CONTROL } from "../server/utils/webhooks.ts"
import { pairComputer, privateWorkspaces, testAuth, testDb, testKeys, byId } from "./helpers.ts"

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

function trackedD1() {
  const baseDb = testDb()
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
  }
}

// ---------------------------------------------------------------------------
// 1. History ETag / 304
// ---------------------------------------------------------------------------

test("workspaceHistoryResponse ETag 304 skips page payloads, invalidates on new/merged events, and enforces ownership before 304", async () => {
  const env = trackedD1()
  const [ws] = await initializeWorkspaces(env.baseDb, "owner")
  const workspaceId = ws!.id
  const defaultFilters = v.parse(HistoryQuery, {})

  // Empty workspace (no history_usage row yet) works on both 200 and 304.
  assert.equal(HISTORY_CACHE_CONTROL, "private, no-cache")
  const empty200 = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [])
  assert.equal(empty200.status, 200)
  assert.match(empty200.etag, /^W\/"[0-9a-f]{64}"$/)
  assert.deepEqual(empty200.body.entries, [])

  env.reset()
  const empty304 = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], empty200.etag)
  assert.equal(empty304.status, 304)
  assert.equal(empty304.etag, empty200.etag)
  assert.equal(env.rpcs, 1)
  assert.equal(env.statements, 1)

  // Add an item (new event) -> invalidates ETag.
  const skill = { kind: "skill" as const, name: "pdf-tools", body: "---\nname: pdf-tools\ndescription: Tools\n---\nUse it." }
  const created = await saveItem(env.baseDb, "owner", workspaceId, skill)

  env.reset()
  const afterCreate = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], empty200.etag)
  assert.equal(afterCreate.status, 200)
  assert.notEqual(afterCreate.etag, empty200.etag)
  assert.deepEqual(afterCreate.body, await workspaceHistoryPage(env.baseDb, "owner", workspaceId, defaultFilters, []))

  // Matching If-None-Match returns 304 with only one metadata query (no event payloads).
  env.reset()
  const hitExact = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], afterCreate.etag)
  assert.equal(hitExact.status, 304)
  assert.equal(env.rpcs, 1)
  assert.equal(env.statements, 1)
  assert.ok(!env.queries.some(q => q.sql.includes('"data"') || q.sql.includes('"actor"')), "304 must not read history payload columns")

  // Strong equivalent and comma-separated ETag list also match.
  const strongTag = afterCreate.etag.slice(2)
  assert.equal((await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], `"other", ${strongTag}`)).status, 304)

  // First edit creates item.updated; second edit within 10m MERGES into the same row (rows unchanged, headId + bytes change).
  const once = await saveItem(env.baseDb, "owner", workspaceId, { ...skill, id: created.id, version: 1, body: skill.body + "\nEdit 1." })
  const afterEdit1 = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], afterCreate.etag)
  assert.equal(afterEdit1.status, 200)
  const rowsBeforeMerge = afterEdit1.body.usage.rows

  await saveItem(env.baseDb, "owner", workspaceId, { ...skill, id: created.id, version: once.version, body: skill.body + "\nEdit 2." })
  const afterMerge = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], afterEdit1.etag)
  assert.equal(afterMerge.status, 200, "merged item.updated must invalidate ETag")
  assert.notEqual(afterMerge.etag, afterEdit1.etag)
  assert.equal(afterMerge.body.usage.rows, rowsBeforeMerge, "merged edit kept same row count")
  assert.match(afterMerge.body.entries[0]!.text, /×2/)

  // Backdated event (headId unchanged, rows + bytes increase) also invalidates ETag.
  await recordHistory(env.baseDb, {
    workspaceId,
    type: "teleproxy.hourly",
    data: { hour: 1, ok: 4, failed: 0 },
    subject: "account:a",
    at: 1_000,
  }, "system")
  const afterBackdated = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], afterMerge.etag)
  assert.equal(afterBackdated.status, 200, "backdated event must invalidate ETag even when headId is unchanged")
  assert.notEqual(afterBackdated.etag, afterMerge.etag)

  // A newer unrelated event keeps the head fixed while a third edit merges below it.
  await recordHistory(env.baseDb, {
    workspaceId, type: "teleproxy.hourly", data: { hour: 2, ok: 1, failed: 0 }, at: Date.now() + 60_000,
  }, "system")
  const beforeThird = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters)
  assert.equal(beforeThird.status, 200)
  await saveItem(env.baseDb, "owner", workspaceId, { ...skill, id: created.id, version: once.version + 1, body: skill.body + "\nEdit 3." })
  const third = await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, [], beforeThird.etag)
  assert.equal(third.status, 200)
  assert.deepEqual(third.body.usage, beforeThird.body.usage)
  assert.match(third.body.entries[1]!.text, /×3/)

  // Distinct query parameters and `hide` lists must produce distinct ETags.
  const variants = await Promise.all([
    workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, ["teleproxy"]),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { area: "skills" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { type: "item.created" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { subject: `item:${created.id}` }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { machineId: "m_1" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { actor: "owner" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { q: "pdf" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { from: "1000" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { to: "9999999999999" }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { before: afterBackdated.body.entries[0]!.id }), []),
    workspaceHistoryResponse(env.d1, "owner", workspaceId, v.parse(HistoryQuery, { limit: "10" }), []),
  ])
  const uniqueEtags = new Set(variants.map(res => res.etag))
  assert.equal(uniqueEtags.size, variants.length, "every filter/hide combination must yield a distinct ETag")

  // Filtered 304 hit matches its own ETag and does not match default ETag.
  const hiddenRes = variants[1]!
  assert.equal((await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, ["teleproxy"], hiddenRes.etag)).status, 304)
  assert.equal((await workspaceHistoryResponse(env.d1, "owner", workspaceId, defaultFilters, ["teleproxy"], afterBackdated.etag)).status, 200)

  // Unauthorized user and missing workspace return 404 BEFORE 304, even with matching ETag or `*`.
  await assert.rejects(workspaceHistoryResponse(env.d1, "stranger", workspaceId, defaultFilters, [], afterBackdated.etag), { status: 404 })
  await assert.rejects(workspaceHistoryResponse(env.d1, "stranger", workspaceId, defaultFilters, [], "*"), { status: 404 })
  await assert.rejects(workspaceHistoryResponse(env.d1, "owner", "ws_missing", defaultFilters, [], "*"), { status: 404 })
})

// ---------------------------------------------------------------------------
// 2. Tasks & Webhooks ETag / 304
// ---------------------------------------------------------------------------

test("listTasksResponse ETag 304 skips run payloads, detects same-length prompt edits and non-latest run transitions, and enforces 404 before 304", async () => {
  const env = trackedD1()
  const [ws] = await privateWorkspaces(env.baseDb, "owner")
  const workspaceId = ws!.id
  const laptop = await machineFromToken(env.baseDb, "Bearer " + (await pairComputer(env.baseDb, "owner", workspaceId, "Laptop")).token)
  const runners = { t3: true, claude: true, codex: true }
  const t0 = Date.parse("2026-01-15T10:00:00Z")

  assert.equal(TASKS_CACHE_CONTROL, "private, no-cache")

  // Create task with >12 runs (15 runs) including multi-byte emoji detail to test top-12 + UTF-8 parity.
  const task = await createTask(env.baseDb, "owner", v.parse(TaskBody, {
    id: workspaceId,
    name: "Morning review",
    prompt: "Review open pull requests.",
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: laptop.id,
    schedule: { every: "hour", timeZone: "UTC" },
  }), t0)

  for (let i = 0; i < 15; i++) {
    await env.baseDb.insert(webhookDeliveries).values({
      id: `wd_hist_${String(i).padStart(2, "0")}`,
      webhookId: task.id,
      at: t0 + (i + 1) * 1000,
      outcome: "accepted",
      state: "finished",
      machineId: laptop.id,
      runner: "claude",
      sessionId: `sess_${i}`,
      detail: `Completed step ${i} 🚀 ${"x".repeat(200)}`,
      claimedAt: t0 + (i + 1) * 1000 + 100,
      finishedAt: t0 + (i + 1) * 1000 + 500,
    })
  }

  // Initial 200 matches listTasks identically.
  const first = await listTasksResponse(env.d1, "owner", workspaceId)
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, await listTasks(env.baseDb, "owner", workspaceId))
  assert.equal(first.body.tasks[0]!.runs.length, 12)

  // 304 hit: 1 batch RPC, zero full run payload rows returned.
  env.reset()
  const hit = await listTasksResponse(env.d1, "owner", workspaceId, first.etag)
  assert.equal(hit.status, 304)
  assert.equal(hit.etag, first.etag)
  assert.equal(env.rpcs, 1)
  assert.ok(env.queries.every(q => q.rows <= 1), "304 summary returns at most 1 row per task, not 12 run rows")

  // Same-length prompt edit MUST invalidate ETag.
  const sameLengthPrompt = "Review open code changes.."
  assert.equal(sameLengthPrompt.length, "Review open pull requests.".length)
  await updateTask(env.baseDb, "owner", v.parse(TaskUpdate, { id: workspaceId, taskId: task.id, prompt: sameLengthPrompt }), t0 + 20_000)
  const afterPromptEdit = await listTasksResponse(env.d1, "owner", workspaceId, first.etag)
  assert.equal(afterPromptEdit.status, 200, "same-length prompt edit must invalidate ETag")
  assert.notEqual(afterPromptEdit.etag, first.etag)
  assert.equal(afterPromptEdit.body.tasks[0]!.prompt, sameLengthPrompt)
  assert.equal((await listTasksResponse(env.d1, "owner", workspaceId, afterPromptEdit.etag)).status, 304)

  // Non-latest in-flight run transitioning queued -> claimed -> started -> finished invalidates ETag at every step!
  const olderRun = await runTask(env.baseDb, "owner", workspaceId, task.id, t0 + 30_000)
  // Insert a NEWER run after olderRun so olderRun is NOT the latest run (max(at) belongs to newerRun).
  const newerRun = await runTask(env.baseDb, "owner", workspaceId, task.id, t0 + 40_000)
  assert.notEqual(olderRun.id, newerRun.id)

  const withQueued = await listTasksResponse(env.d1, "owner", workspaceId, afterPromptEdit.etag)
  assert.equal(withQueued.status, 200)
  assert.equal((await listTasksResponse(env.d1, "owner", workspaceId, withQueued.etag)).status, 304)

  // Transition olderRun: queued -> claimed (limit 1 claims oldest queued run, i.e., olderRun).
  const claimed = await claimDeliveriesFromToken(env.baseDb, byId(laptop), runners, t0 + 41_000, 1)
  assert.equal(claimed.deliveries[0]!.id, olderRun.id)
  const afterClaimed = await listTasksResponse(env.d1, "owner", workspaceId, withQueued.etag)
  assert.equal(afterClaimed.status, 200, "non-latest run queued->claimed must invalidate ETag")
  assert.notEqual(afterClaimed.etag, withQueued.etag)

  // Transition olderRun: claimed -> started.
  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: olderRun.id, status: "started", runner: "claude", sessionId: "s_old" }, t0 + 42_000)
  const afterStarted = await listTasksResponse(env.d1, "owner", workspaceId, afterClaimed.etag)
  assert.equal(afterStarted.status, 200, "non-latest run claimed->started must invalidate ETag")
  assert.notEqual(afterStarted.etag, afterClaimed.etag)

  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: olderRun.id, status: "started", runner: "claude", sessionId: "s_new" }, t0 + 42_000)
  const repeated = await listTasksResponse(env.d1, "owner", workspaceId, afterStarted.etag)
  assert.equal(repeated.status, 200)
  assert.notEqual(repeated.etag, afterStarted.etag)
  assert.equal((await listTasksResponse(env.d1, "owner", workspaceId, repeated.etag)).status, 304)

  // Transition olderRun: started -> finished.
  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: olderRun.id, status: "finished", runner: "claude", sessionId: "s_old", detail: "All green ✅" }, t0 + 43_000)
  const afterFinished = await listTasksResponse(env.d1, "owner", workspaceId, afterStarted.etag)
  assert.equal(afterFinished.status, 200, "non-latest run started->finished must invalidate ETag")
  assert.notEqual(afterFinished.etag, afterStarted.etag)
  assert.equal((await listTasksResponse(env.d1, "owner", workspaceId, afterFinished.etag)).status, 304)

  // Deleting target machine nulls machineId via FK -> invalidates ETag.
  await removeMachine(env.baseDb, "owner", workspaceId, laptop.id)
  const afterDeleteMachine = await listTasksResponse(env.d1, "owner", workspaceId, afterFinished.etag)
  assert.equal(afterDeleteMachine.status, 200)
  assert.notEqual(afterDeleteMachine.etag, afterFinished.etag)

  // Unauthorized / missing workspace returns 404 BEFORE 304.
  await assert.rejects(listTasksResponse(env.d1, "stranger", workspaceId, afterDeleteMachine.etag), { status: 404 })
  await assert.rejects(listTasksResponse(env.d1, "stranger", workspaceId, "*"), { status: 404 })
  await assert.rejects(listTasksResponse(env.d1, "owner", "ws_missing", "*"), { status: 404 })
})

test("listWebhooksResponse ETag 304 skips delivery payloads, detects same-length prompt edits and non-latest delivery transitions, and enforces 404 before 304", async () => {
  const env = trackedD1()
  const [ws] = await privateWorkspaces(env.baseDb, "owner")
  const workspaceId = ws!.id
  const laptop = await machineFromToken(env.baseDb, "Bearer " + (await pairComputer(env.baseDb, "owner", workspaceId, "Laptop")).token)
  const runners = { t3: true, claude: true, codex: true }
  const t0 = Date.parse("2026-01-15T12:00:00Z")

  assert.equal(WEBHOOKS_CACHE_CONTROL, "private, no-cache")

  // Empty workspace works on 200 and 304.
  const empty200 = await listWebhooksResponse(env.d1, "owner", workspaceId)
  assert.equal(empty200.status, 200)
  assert.deepEqual(empty200.body, { webhooks: [], deliveries: [] })
  assert.equal((await listWebhooksResponse(env.d1, "owner", workspaceId, empty200.etag)).status, 304)

  // Create webhook with signing secret + 55 deliveries (>50 cap) including emoji detail.
  const created = await createWebhook(env.baseDb, "owner", v.parse(WebhookBody, {
    id: workspaceId,
    name: "PR hooks",
    prompt: "Check pull request diffs.",
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: laptop.id,
    signature: { header: "x-sig", encoding: "hex", prefix: "sha256=", secret: "super-secret-signing-key-1234" },
  }))
  const [, , , hookId] = new URL(created.url).pathname.split("/")

  for (let i = 0; i < 55; i++) {
    await env.baseDb.insert(webhookDeliveries).values({
      id: `wd_wh_${String(i).padStart(2, "0")}`,
      webhookId: hookId!,
      at: t0 + i * 1000,
      outcome: "accepted",
      state: "finished",
      machineId: laptop.id,
      runner: "codex",
      sessionId: `wsess_${i}`,
      detail: `Done #${i} 🎉 ${"y".repeat(200)}`,
      finishedAt: t0 + i * 1000 + 400,
    })
  }

  const first = await listWebhooksResponse(env.d1, "owner", workspaceId)
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, await listWebhooks(env.baseDb, "owner", workspaceId))
  assert.equal(first.body.deliveries.length, 50)
  assert.ok(!JSON.stringify(first.body).includes("super-secret-signing-key-1234"))

  // 304 hit: 1 batch RPC, delivery summary query returns 1 row (not 50).
  env.reset()
  const hit = await listWebhooksResponse(env.d1, "owner", workspaceId, first.etag)
  assert.equal(hit.status, 304)
  assert.equal(hit.etag, first.etag)
  assert.equal(env.rpcs, 1)
  assert.ok(env.queries.every(q => q.rows <= 1), "304 returns 1 summary row instead of 50 delivery rows")

  // Same-length prompt edit invalidates ETag.
  const editedPrompt = "Check pull request tests."
  assert.equal(editedPrompt.length, "Check pull request diffs.".length)
  await env.baseDb.update(webhooks).set({ prompt: editedPrompt }).where(eq(webhooks.id, hookId!))
  const afterPrompt = await listWebhooksResponse(env.d1, "owner", workspaceId, first.etag)
  assert.equal(afterPrompt.status, 200, "same-length webhook prompt edit must invalidate ETag")
  assert.notEqual(afterPrompt.etag, first.etag)

  // Non-latest delivery transitions queued -> claimed -> started -> failed invalidate ETag at every step.
  // Seed the queue without initializing the process-wide webhook rate limiter.
  const older = { id: "wd_older", at: t0 + 100_000 }
  const newer = { id: "wd_newer", at: t0 + 110_000 }
  for (const delivery of [older, newer]) {
    await env.baseDb.insert(webhookDeliveries).values({
      ...delivery, webhookId: hookId!, outcome: "accepted", state: "queued", payload: "{}",
    })
  }

  const withQueued = await listWebhooksResponse(env.d1, "owner", workspaceId, afterPrompt.etag)
  assert.equal(withQueued.status, 200)
  assert.equal((await listWebhooksResponse(env.d1, "owner", workspaceId, withQueued.etag)).status, 304)

  const claimed = await claimDeliveriesFromToken(env.baseDb, byId(laptop), runners, t0 + 111_000, 1)
  assert.equal(claimed.deliveries[0]!.id, older.id)
  const afterClaim = await listWebhooksResponse(env.d1, "owner", workspaceId, withQueued.etag)
  assert.equal(afterClaim.status, 200, "non-latest delivery queued->claimed must invalidate ETag")

  // Model an expired lease being reclaimed between polls, with no change in state.
  const other = await machineFromToken(env.baseDb, "Bearer " + (await pairComputer(env.baseDb, "owner", workspaceId, "Other")).token)
  await env.baseDb.update(webhookDeliveries).set({ machineId: other.id }).where(eq(webhookDeliveries.id, older.id))
  const reassigned = await listWebhooksResponse(env.d1, "owner", workspaceId, afterClaim.etag)
  assert.equal(reassigned.status, 200)
  await env.baseDb.update(webhookDeliveries).set({ machineId: laptop.id }).where(eq(webhookDeliveries.id, older.id))

  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: older.id, status: "started", runner: "t3", sessionId: "t3_1" }, t0 + 112_000)
  const afterStart = await listWebhooksResponse(env.d1, "owner", workspaceId, afterClaim.etag)
  assert.equal(afterStart.status, 200, "non-latest delivery claimed->started must invalidate ETag")

  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: older.id, status: "started", runner: "t3", sessionId: "t3_2" }, t0 + 112_000)
  const repeated = await listWebhooksResponse(env.d1, "owner", workspaceId, afterStart.etag)
  assert.equal(repeated.status, 200)
  assert.notEqual(repeated.etag, afterStart.etag)
  assert.equal((await listWebhooksResponse(env.d1, "owner", workspaceId, repeated.etag)).status, 304)

  await reportDeliveryFromToken(env.baseDb, byId(laptop), { action: "report", id: older.id, status: "failed", runner: "t3", sessionId: "t3_1", detail: "Boom 💥" }, t0 + 113_000)
  const afterFail = await listWebhooksResponse(env.d1, "owner", workspaceId, afterStart.etag)
  assert.equal(afterFail.status, 200, "non-latest delivery started->failed must invalidate ETag")
  assert.equal((await listWebhooksResponse(env.d1, "owner", workspaceId, afterFail.etag)).status, 304)

  // Toggling enabled invalidates ETag.
  await setWebhookEnabled(env.baseDb, "owner", { id: workspaceId, webhookId: hookId!, enabled: false })
  const afterDisable = await listWebhooksResponse(env.d1, "owner", workspaceId, afterFail.etag)
  assert.equal(afterDisable.status, 200)
  assert.notEqual(afterDisable.etag, afterFail.etag)

  // Unauthorized / missing workspace returns 404 BEFORE 304.
  await assert.rejects(listWebhooksResponse(env.d1, "stranger", workspaceId, afterDisable.etag), { status: 404 })
  await assert.rejects(listWebhooksResponse(env.d1, "stranger", workspaceId, "*"), { status: 404 })
  await assert.rejects(listWebhooksResponse(env.d1, "owner", "ws_missing", "*"), { status: 404 })
})

// ---------------------------------------------------------------------------
// 3. Method-aware slim SQL on /api/skills/:itemId/releases/:version/mcp
// ---------------------------------------------------------------------------

test("release MCP slim SQL produces byte-identical JSON-RPC responses while avoiding unnecessary body/files reads", async () => {
  const env = trackedD1()
  await env.baseDb.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true },
    { id: "peer", name: "Peer", email: "peer@example.test", emailVerified: true },
  ])
  const ownerWs = await createWorkspace(env.baseDb, "owner", "Main")
  const peerWs = await createWorkspace(env.baseDb, "peer", "PeerMain")
  const keys = testKeys(env.baseDb)
  const library = await skillLibrary(env.baseDb, "owner", ownerWs.id)

  const bigBody = `---\nname: big-skill\ndescription: Large release with sidecars\n---\n# Guide\n${"A".repeat(40_000)}\n🚀`
  const sidecarNested = `Nested guide with emoji 🎯\n${"B".repeat(2_000)}`
  const hugeOtherSidecar = "C".repeat(80_000)
  const folder = {
    name: "big-skill",
    body: bigBody,
    files: {
      "z-huge.txt": hugeOtherSidecar,
      "references/nested/guide.md": sidecarNested,
      "empty.txt": "",
      "scripts/run.mjs": "export default 1\n",
    },
  }
  const { itemId } = await library.run({ action: "publish", ...folder })
  const { token } = await skillTokenRequest(env.baseDb, keys, "owner", ownerWs.id, { action: "token", itemId })
  const authHeader = `Bearer ${token}`

  const makeReq = (body: unknown, method = "POST") =>
    new Request("https://example.test/mcp", {
      method,
      headers: method === "POST"
        ? { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", authorization: authHeader }
        : { authorization: authHeader },
      ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    })

  async function runSlim(req: Request, authorization: string | null = authHeader, targetItemId = itemId, version = 1) {
    const handler = defineHandler(async (event) => {
      const plan = await peekReleaseMcpPlan(event.req)
      const data = await releaseMcpForToken(env.d1, keys, authorization, targetItemId, version, plan)
      const mcp = releaseMcpFromData(data)
      if (mcp) return mcp(event)
      return releaseMcp(await releaseForToken(env.d1, keys, authorization, targetItemId, version))(event)
    })
    const res = await handler.fetch(req)
    return { status: res.status, text: await res.text() }
  }

  async function runBaseline(req: Request, authorization: string | null = authHeader, targetItemId = itemId, version = 1) {
    const handler = defineHandler(async (event) =>
      releaseMcp(await releaseForToken(env.baseDb, keys, authorization, targetItemId, version))(event),
    )
    const res = await handler.fetch(req)
    return { status: res.status, text: await res.text() }
  }

  // Full 5-request session (+ SKILL.md, nested sidecar, empty sidecar, tools/list, resources/templates/list).
  const cases: { label: string; payload: unknown; method?: string; maxDbBytes: number; expectBodyCol?: boolean; expectFilesCol?: boolean }[] = [
    {
      label: "initialize",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "notifications/initialized",
      payload: { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "ping",
      payload: { jsonrpc: "2.0", id: 2, method: "ping", params: {} },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "tools/list",
      payload: { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "resources/templates/list",
      payload: { jsonrpc: "2.0", id: 4, method: "resources/templates/list", params: {} },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "resources/list",
      payload: { jsonrpc: "2.0", id: 5, method: "resources/list", params: {} },
      maxDbBytes: 2_500,
    },
    {
      label: "resources/read SKILL.md",
      payload: { jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "skill://big-skill/SKILL.md" } },
      maxDbBytes: 45_000, // body (~40KB) only, NOT 80KB z-huge.txt!
      expectFilesCol: false,
    },
    {
      label: "resources/read nested sidecar",
      payload: { jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "skill://big-skill/references/nested/guide.md" } },
      maxDbBytes: 4_500, // nested (~2KB) only, NOT 40KB body or 80KB z-huge.txt!
      expectBodyCol: false,
    },
    {
      label: "resources/read empty sidecar",
      payload: { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "skill://big-skill/empty.txt" } },
      maxDbBytes: 1_500,
      expectBodyCol: false,
    },
    {
      label: "resources/read missing file",
      payload: { jsonrpc: "2.0", id: 9, method: "resources/read", params: { uri: "skill://big-skill/missing.md" } },
      maxDbBytes: 1_500,
      expectBodyCol: false,
    },
    {
      label: "resources/read invalid URI scheme",
      payload: { jsonrpc: "2.0", id: 10, method: "resources/read", params: { uri: "https://example.test/SKILL.md" } },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "resources/read wrong skill name",
      payload: { jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: "skill://other-skill/SKILL.md" } },
      maxDbBytes: 1_500,
      expectFilesCol: false,
    },
    {
      label: "resources/read missing uri param",
      payload: { jsonrpc: "2.0", id: 12, method: "resources/read", params: {} },
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
    {
      label: "GET method (405)",
      payload: null,
      method: "GET",
      maxDbBytes: 1_500,
      expectBodyCol: false,
      expectFilesCol: false,
    },
  ]

  for (const c of cases) {
    env.reset()
    const slim = await runSlim(makeReq(c.payload, c.method))
    const base = await runBaseline(makeReq(c.payload, c.method))
    assert.equal(slim.status, base.status, `${c.label}: HTTP status mismatch`)
    assert.equal(slim.text, base.text, `${c.label}: response body must be byte-identical`)
    assert.equal(env.rpcs, 1, `${c.label}: expected 1 D1 RPC`)
    assert.ok(env.returnedBytes < c.maxDbBytes, `${c.label}: returned ${env.returnedBytes} bytes, expected < ${c.maxDbBytes}`)
    if (c.expectBodyCol === false) {
      assert.ok(!env.queries[0]!.sql.includes('"skill_releases"."body"'), `${c.label}: SQL must not reference skill_releases.body`)
    }
    if (c.expectFilesCol === false) {
      assert.ok(!env.queries[0]!.sql.includes('"skill_releases"."files"'), `${c.label}: SQL must not reference skill_releases.files`)
    }
  }

  // JSON-RPC batch request and unknown method fall back cleanly and match baseline byte-for-byte.
  for (const [label, payload] of [
    ["JSON-RPC batch", [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }]],
    ["unknown method", { jsonrpc: "2.0", id: 99, method: "custom/unknown", params: {} }],
  ] as const) {
    const slim = await runSlim(makeReq(payload))
    const base = await runBaseline(makeReq(payload))
    assert.equal(slim.status, base.status, `${label}: HTTP status mismatch`)
    assert.equal(slim.text, base.text, `${label}: response body must be byte-identical`)
  }

  // Huge frontmatter (>4096 bytes) on resources/list falls back cleanly and matches baseline byte-for-byte.
  const longMetadata = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, "v".repeat(60)]))
  const hugeFmBody = `---\nname: huge-fm\ndescription: Huge frontmatter test\nmetadata:\n${Object.entries(longMetadata).map(([k, val]) => `  ${k}: ${val}`).join("\n")}\n---\nBody`
  const { itemId: hugeFmId } = await library.run({ action: "publish", name: "huge-fm", body: hugeFmBody, files: { "a.md": "A" } })
  const { token: hugeFmToken } = await skillTokenRequest(env.baseDb, keys, "owner", ownerWs.id, { action: "token", itemId: hugeFmId })
  const hugeFmListPayload = { jsonrpc: "2.0", id: 20, method: "resources/list", params: {} }
  const hugeFmSlim = await runSlim(makeReq(hugeFmListPayload), `Bearer ${hugeFmToken}`, hugeFmId, 1)
  const hugeFmBase = await runBaseline(makeReq(hugeFmListPayload), `Bearer ${hugeFmToken}`, hugeFmId, 1)
  assert.equal(hugeFmSlim.status, hugeFmBase.status)
  assert.equal(hugeFmSlim.text, hugeFmBase.text)

  // Shared skill grant + revoked grant parity.
  await library.run({ action: "share", itemId, email: "peer@example.test", role: "read" })
  const peerLib = await skillLibrary(env.baseDb, "peer", peerWs.id)
  const peerList = await peerLib.list()
  const invitationId = peerList.invitations[0]!.id
  const { itemId: peerItemId } = await peerLib.run({ action: "accept", invitationId, version: 1 })
  const { token: peerToken } = await skillTokenRequest(env.baseDb, keys, "peer", peerWs.id, { action: "token", itemId: peerItemId })

  const pingReq = { jsonrpc: "2.0", id: 30, method: "ping", params: {} }
  const peerSlim = await runSlim(makeReq(pingReq), `Bearer ${peerToken}`, peerItemId, 1)
  const peerBase = await runBaseline(makeReq(pingReq), `Bearer ${peerToken}`, peerItemId, 1)
  assert.equal(peerSlim.status, 200)
  assert.equal(peerSlim.text, peerBase.text)

  // Revoke grant -> both slim and baseline reject with 401!
  const details = await library.show(itemId)
  await library.run({ action: "revoke", itemId, grantId: details.grants[0]!.id })
  await assert.rejects(releaseMcpForToken(env.d1, keys, `Bearer ${peerToken}`, peerItemId, 1, { kind: "meta" }), { status: 401 })
  await assert.rejects(releaseForToken(env.baseDb, keys, `Bearer ${peerToken}`, peerItemId, 1), { status: 401 })

  // Invalid token, non-member, and missing release version match baseline error statuses.
  await assert.rejects(releaseMcpForToken(env.d1, keys, "Bearer ep_invalid", itemId, 1, { kind: "meta" }), { status: 401 })
  await assert.rejects(releaseMcpForToken(env.d1, keys, authHeader, itemId, 1, { kind: "meta" }, () => false), { status: 401 })
  await assert.rejects(releaseMcpForToken(env.d1, keys, authHeader, itemId, 99, { kind: "meta" }), { status: 404 })

  // Organization agent token parity across meta, list, and read.
  const auth = testAuth(env.baseDb)
  const ownerAuth = auth.as("owner")
  await organizationRequest(env.baseDb, ownerAuth, "owner", ownerWs.id, { action: "create", slug: "acme" })
  const orgPublished = await organizationRequest(env.baseDb, ownerAuth, "owner", ownerWs.id, {
    action: "skills",
    slug: "acme",
    input: { action: "publish", name: "org-skill", body: "---\nname: org-skill\ndescription: Org skill\n---\nHello org", files: { "sub/x.md": "X" } },
  })
  assert.ok("itemId" in orgPublished && typeof orgPublished.itemId === "string")
  const orgItemId = orgPublished.itemId
  const agentTok = await organizationRequest(env.baseDb, ownerAuth, "owner", ownerWs.id, { action: "agent-token", slug: "acme", name: "ci", itemIds: [orgItemId] })
  assert.ok("token" in agentTok)
  const orgAuth = `Bearer ${agentTok.token}`
  for (const payload of [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "resources/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "skill://org-skill/sub/x.md" } },
  ]) {
    const slim = await runSlim(makeReq(payload), orgAuth, orgItemId, 1)
    const base = await runBaseline(makeReq(payload), orgAuth, orgItemId, 1)
    assert.equal(slim.status, base.status)
    assert.equal(slim.text, base.text)
  }
  await assert.rejects(releaseMcpForToken(env.d1, keys, orgAuth, itemId, 1, { kind: "meta" }), { status: 401 })

  // Confirm DB still untouched (zero unexpected mutations to skill_releases).
  const relRows = await env.baseDb.select({ itemId: skillReleases.itemId }).from(skillReleases)
  assert.equal(relRows.length, 3)
})
