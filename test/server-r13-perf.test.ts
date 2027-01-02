import assert from "node:assert/strict"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import { defineHandler } from "h3"
import * as v from "valibot"
import { user } from "../server/databases/default/auth.ts"
import { skillExclusions, teleproxyReports } from "../server/databases/default/everyplace.ts"
import { history, historyUsage } from "../server/databases/default/history.ts"
import { createWorkspace, deviceSync, machineFromToken, saveItem, setPrimary, type Db } from "../server/utils/everyplace.ts"
import { historyId, historyPage, HistoryQuery, recordHistory } from "../server/utils/history.ts"
import { organizationSkills, skillLibrary, skillLog, skillRequest } from "../server/utils/skill-library.ts"
import { deviceQuota, queueReset, readTeleproxyWithReader, readTeleproxyWithReaderResponse, TELEPROXY_CACHE_CONTROL } from "../server/utils/teleproxy.ts"
import { manageReader } from "../server/utils/teleproxy-reader.ts"
import { pairComputer, testDb } from "./helpers.ts"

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
  const queries: { sql: string; params: SQLInputValue[] }[] = []

  const toSqlParams = (params: readonly unknown[]): SQLInputValue[] =>
    params.map(param => {
      if (typeof param === "boolean") return param ? 1 : 0
      if (isSqlValue(param)) return param
      throw new Error(`Unsupported SQL param: ${typeof param}`)
    })

  const runStmt = (sql: string, params: SQLInputValue[], mode: "all" | "raw" | "run" | "first") => {
    statements++
    queries.push({ sql, params })
    const prepared = sqlite.prepare(sql)
    if (mode === "all") {
      const names = prepared.columns().map(c => c.name)
      assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], `Duplicate D1 column names in: ${sql}`)
      return { results: prepared.all(...params), success: true, meta: {} }
    }
    if (mode === "raw") {
      prepared.setReturnArrays(true)
      return prepared.all(...params)
    }
    if (mode === "first") {
      return prepared.get(...params) ?? null
    }
    prepared.run(...params)
    return { results: [], success: true, meta: {} }
  }

  const makeStatement = (sql: string, params: SQLInputValue[] = []) => ({
    sql,
    params,
    bind(...bound: unknown[]) {
      return makeStatement(sql, toSqlParams(bound))
    },
    async all() {
      rpcs++
      return runStmt(sql, params, "all")
    },
    async raw() {
      rpcs++
      return runStmt(sql, params, "raw")
    },
    async run() {
      rpcs++
      return runStmt(sql, params, "run")
    },
    async first() {
      rpcs++
      return runStmt(sql, params, "first")
    },
  })

  const client = {
    prepare(sql: string) {
      return makeStatement(sql)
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

  // Matches drizzle-orm/d1 client interface without bare `as` assertions.
  const d1Client: Parameters<typeof drizzleD1>[0] = Object.assign(client, {
    async exec(sql: string) {
      sqlite.exec(sql)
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
    reset() {
      rpcs = 0
      statements = 0
      queries.length = 0
    },
  }
}

function makeAccount(i: number, checkedAt: number) {
  return {
    id: i.toString(16).padStart(32, "0"),
    name: `Account ${i}`,
    provider: "codex" as const,
    state: "ready" as const,
    checkedAt,
    session: { left: 80, renews: checkedAt + 3_600_000 },
    week: { left: 60, renews: checkedAt + 86_400_000 },
    models: [],
    plan: "plus" as const,
    credits: 2,
    creditExpiries: [checkedAt + 7_200_000],
    eligible: true,
    activity: Array.from({ length: 12 }, (_, j) => ({
      time: `${String(j).padStart(2, "0")}:00-${String(j).padStart(2, "0")}:10`,
      success: 5,
      failed: 0,
    })),
  }
}

test("EXPLAIN QUERY PLAN selects optimal index for all 12 history filter combinations (un-analyzed and analyzed)", async () => {
  const tracked = trackedD1()
  const db = tracked.d1
  const ws = await createWorkspace(db, "owner", "Personal")
  const workspaceId = ws.id

  // Populate 1,200 skewed rows across 120 subjects, 6 types, 4 machines, 4 actors so ANALYZE has realistic stats.
  const baseAt = Date.parse("2026-06-01T00:00:00Z")
  const typePool = ["item.updated", "task.created", "task.updated", "webhook.created", "machine.updated", "teleproxy.hourly"] as const
  const actorPool = ["owner", "agent:codex", "machine:mc_0", "system"] as const
  const batchRows = await Promise.all(Array.from({ length: 1_200 }, async (_, i) => {
    const type = typePool[i % typePool.length]!
    const subject = `subj:${i % 120}`
    const at = baseAt + i * 1_000
    const data = type === "item.updated"
      ? { kind: "skill", from: 1, to: 2 }
      : type === "task.updated" || type === "machine.updated"
        ? { fields: ["name"] }
        : type === "webhook.created"
          ? { provider: "claude" }
          : type === "teleproxy.hourly"
            ? { hour: i, ok: 1, failed: 0 }
            : {}
    return {
      id: await historyId(at, `skew-${i}`),
      workspaceId,
      at,
      type,
      v: 1,
      subject,
      label: `Item ${i % 120}`,
      actor: actorPool[i % actorPool.length]!,
      machineId: `mc_${i % 4}`,
      data,
      bytes: 120,
    }
  }))
  for (let i = 0; i < batchRows.length; i += 200) {
    await db.insert(history).values(batchRows.slice(i, i + 200))
  }
  await db.insert(historyUsage).values({ workspaceId, bytes: batchRows.length * 120, rows: batchRows.length })

  const explainLastHistorySelect = () => {
    const select = tracked.queries.find(q => /from ["`]history["`]/.test(q.sql))
    assert.ok(select, "Expected a SELECT from history")
    const rows = tracked.sqlite.prepare(`EXPLAIN QUERY PLAN ${select.sql}`).all(...select.params)
    return rows.map(r => String(Reflect.get(r, "detail"))).join(" | ")
  }

  const from = String(baseAt)
  const to = String(baseAt + 1_200 * 1_000)
  const cursor = await historyId(baseAt + 600 * 1_000, "cursor")

  const cases: readonly {
    name: string
    filters: Record<string, string>
    expectPattern: RegExp
    expectCompound?: boolean
  }[] = [
    { name: "1. date-only (from+to)", filters: { from, to }, expectPattern: /USING INDEX history_workspace_idx \(workspace_id=\? AND id>\? AND id<\?\)/, expectCompound: false },
    { name: "2. subject only", filters: { subject: "subj:1" }, expectPattern: /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\?\)/, expectCompound: false },
    { name: "3. subject + from + to", filters: { subject: "subj:1", from, to }, expectPattern: /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, expectCompound: false },
    { name: "4. subject + type", filters: { subject: "subj:1", type: "task.created" }, expectPattern: /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\?\)/, expectCompound: false },
    { name: "5. subject + type + from + to", filters: { subject: "subj:1", type: "task.created", from, to }, expectPattern: /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, expectCompound: false },
    { name: "6. area + subject (bypass UNION ALL)", filters: { area: "tasks", subject: "subj:1" }, expectPattern: /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\?\)/, expectCompound: false },
    { name: "7. area + subject + from + to (bypass UNION ALL)", filters: { area: "tasks", subject: "subj:1", from, to }, expectPattern: /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, expectCompound: false },
    { name: "8. area + machineId (keep UNION ALL)", filters: { area: "tasks", machineId: "mc_0" }, expectPattern: /USING INDEX history_type_idx \(workspace_id=\? AND type=\?\)/, expectCompound: true },
    { name: "9. area + machineId + from + to (keep UNION ALL)", filters: { area: "tasks", machineId: "mc_0", from, to }, expectPattern: /USING INDEX history_type_idx \(workspace_id=\? AND type=\? AND id>\? AND id<\?\)/, expectCompound: true },
    { name: "10. type + from + to (no subject)", filters: { type: "task.created", from, to }, expectPattern: /USING INDEX history_type_idx \(workspace_id=\? AND type=\? AND id>\? AND id<\?\)/, expectCompound: false },
    { name: "11. machineId + from + to + before", filters: { machineId: "mc_0", from, to, before: cursor }, expectPattern: /USING INDEX history_workspace_machine_idx \(workspace_id=\? AND machine_id=\? AND id>\? AND id<\?\)/, expectCompound: false },
    { name: "12. actor + from + to", filters: { actor: "agent", from, to }, expectPattern: /USING INDEX history_workspace_actor_kind_idx \(workspace_id=\? AND <expr>=\? AND id>\? AND id<\?\)/, expectCompound: false },
  ]

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") tracked.sqlite.exec("ANALYZE")

    // Check all 12 page filter combinations
    for (const c of cases) {
      tracked.reset()
      const res = await historyPage(db, workspaceId, v.parse(HistoryQuery, c.filters))
      const plan = explainLastHistorySelect()
      assert.match(plan, c.expectPattern, `${phase} [${c.name}]: ${plan}`)
      assert.doesNotMatch(plan, /\bSCAN history\b/, `${phase} [${c.name}]: ${plan}`)
      if (c.expectCompound !== undefined) {
        assert.equal(plan.includes("UNION ALL"), c.expectCompound, `${phase} [${c.name}] compound=${c.expectCompound}: ${plan}`)
      }
      assert.ok(res.entries.length > 0, `${phase} [${c.name}] returned 0 entries`)
    }

    // Check historyStatements merge lookup picks history_subject_idx (not workspace_idx or type_idx)
    tracked.reset()
    await recordHistory(db, {
      workspaceId,
      type: "item.updated",
      subject: "subj:0",
      at: baseAt + (phase === "un-analyzed" ? 1_201_000 : 2_400_000),
      data: { kind: "skill", from: 2, to: 3 },
    }, "owner")
    const mergePlan = explainLastHistorySelect()
    assert.match(mergePlan, /USING INDEX history_subject_idx \(workspace_id=\? AND subject=\? AND id>\? AND id<\?\)/, `${phase} [merge]: ${mergePlan}`)
    assert.doesNotMatch(mergePlan, /history_workspace_idx|history_type_idx/, `${phase} [merge]: ${mergePlan}`)

    // Hidden area + subject still returns empty without scanning workspace index
    tracked.reset()
    const hidden = await historyPage(db, workspaceId, v.parse(HistoryQuery, { area: "teleproxy", subject: "subj:5" }), ["teleproxy"])
    assert.deepEqual(hidden.entries, [])
    assert.ok(!explainLastHistorySelect().includes("history_workspace_idx"))
  }
})

test("teleproxy.get ETag/304 skips accounts blob in SQL, invalidates on every field, and enforces 404/403 before 304", async () => {
  const tracked = trackedD1()
  const db = tracked.d1

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "other", name: "Other", email: "other@example.org", emailVerified: true },
  ])
  const ws = await createWorkspace(db, "owner", "Personal")
  const { machineId: m1 } = await pairComputer(tracked.baseDb, "owner", ws.id, "Primary-1")
  const { machineId: m2 } = await pairComputer(tracked.baseDb, "owner", ws.id, "Primary-2")

  const VALID_STRONG_ETAG = /^"[!#$%&'()*+,\-./0-9:;<=>?@A-Z[\]^_`a-z{|}~]+"$/

  const handler = defineHandler(async (event) => {
    const userId = event.req.headers.get("x-user-id") ?? "owner"
    const wsId = event.req.headers.get("x-workspace-id") ?? ws.id
    const users = event.req.headers.get("x-users") ?? "owner"
    const result = await readTeleproxyWithReaderResponse(db, userId, wsId, users, event.req.headers.get("if-none-match"))
    event.res.headers.set("etag", result.etag)
    event.res.headers.set("cache-control", TELEPROXY_CACHE_CONTROL)
    if (result.status === 304) {
      event.res.status = 304
      return
    }
    return result.body
  })

  const fetchTeleproxy = (opts: { userId?: string; wsId?: string; users?: string; ifNoneMatch?: string } = {}) =>
    handler.fetch(new Request("https://example.test/api/workspaces/ws/teleproxy", {
      headers: {
        ...(opts.userId !== undefined ? { "x-user-id": opts.userId } : {}),
        ...(opts.wsId !== undefined ? { "x-workspace-id": opts.wsId } : {}),
        ...(opts.users !== undefined ? { "x-users": opts.users } : {}),
        ...(opts.ifNoneMatch !== undefined ? { "if-none-match": opts.ifNoneMatch } : {}),
      },
    }))

  // 1. Empty state (no primary, no reader) -> 200 with private, no-cache and valid ETag; 304 on match
  const emptyRes = await fetchTeleproxy()
  assert.equal(emptyRes.status, 200)
  assert.equal(emptyRes.headers.get("cache-control"), "private, no-cache")
  const etagEmptyNoReader = emptyRes.headers.get("etag")!
  assert.match(etagEmptyNoReader, VALID_STRONG_ETAG)
  assert.deepEqual(await emptyRes.json(), { report: null, hasReader: false })

  const empty304 = await fetchTeleproxy({ ifNoneMatch: etagEmptyNoReader })
  assert.equal(empty304.status, 304)
  assert.equal(empty304.headers.get("cache-control"), "private, no-cache")
  assert.equal(empty304.headers.get("etag"), etagEmptyNoReader)
  assert.equal(await empty304.text(), "")

  // 2. hasReader change invalidates ETag even when report is null
  await manageReader(db, "owner", ws.id, "owner", "create")
  const withReaderEmpty = await fetchTeleproxy({ ifNoneMatch: etagEmptyNoReader })
  assert.equal(withReaderEmpty.status, 200)
  const etagEmptyWithReader = withReaderEmpty.headers.get("etag")!
  assert.notEqual(etagEmptyWithReader, etagEmptyNoReader)
  assert.deepEqual(await withReaderEmpty.json(), { report: null, hasReader: true })
  assert.equal((await fetchTeleproxy({ ifNoneMatch: etagEmptyWithReader })).status, 304)

  // 3. Populated report with 30 large accounts (~15+ KB JSON)
  await setPrimary(db, "owner", ws.id, m1, null)
  const checkedAt = Date.now()
  const snap1 = crypto.randomUUID()
  const accounts1 = Array.from({ length: 30 }, (_, i) => makeAccount(i, checkedAt))
  await deviceQuota(db, m1, { action: "report", snapshot: snap1, accounts: accounts1 })

  tracked.reset()
  const full200 = await fetchTeleproxy({ ifNoneMatch: etagEmptyWithReader })
  assert.equal(full200.status, 200)
  assert.equal(full200.headers.get("cache-control"), "private, no-cache")
  const etag1 = full200.headers.get("etag")!
  assert.match(etag1, VALID_STRONG_ETAG)
  assert.notEqual(etag1, etagEmptyWithReader)
  assert.equal(tracked.rpcs, 1)
  const raw200 = tracked.sqlite.prepare(tracked.queries[0]!.sql).get(...tracked.queries[0]!.params)
  const raw200Accounts = raw200 && Reflect.get(raw200, "accounts")
  assert.ok(typeof raw200Accounts === "string" && raw200Accounts.length > 10_000, `expected >10 KB accounts on 200, got ${String(raw200Accounts).length}`)
  const body1: unknown = await full200.json()
  assert.deepEqual(body1, await readTeleproxyWithReader(db, "owner", ws.id, "owner"))

  // 4. Matching If-None-Match (exact, weak W/, comma list, *) returns 304 and skips accounts blob in SQL
  for (const inm of [etag1, `W/${etag1}`, `"stale", W/${etag1}, "other"`, "*"]) {
    tracked.reset()
    const res304 = await fetchTeleproxy({ ifNoneMatch: inm })
    assert.equal(res304.status, 304, `expected 304 for ${inm}`)
    assert.equal(res304.headers.get("etag"), etag1)
    assert.equal(res304.headers.get("cache-control"), "private, no-cache")
    assert.equal(tracked.rpcs, 1)
    const raw304 = tracked.sqlite.prepare(tracked.queries[0]!.sql).get(...tracked.queries[0]!.params)
    assert.equal(raw304 && Reflect.get(raw304, "accounts"), null, `SQL must return NULL accounts on 304 for ${inm}`)
  }

  // 5. Revoking reader changes ETag on populated report
  await manageReader(db, "owner", ws.id, "owner", "revoke")
  const afterRevoke = await fetchTeleproxy({ ifNoneMatch: etag1 })
  assert.equal(afterRevoke.status, 200)
  const etagNoReader = afterRevoke.headers.get("etag")!
  assert.notEqual(etagNoReader, etag1)
  assert.equal((await fetchTeleproxy({ ifNoneMatch: etagNoReader })).status, 304)

  // 6. Reset lifecycle (queue -> claim -> finish -> cleared by report) each invalidates ETag AND keeps valid ETag syntax!
  const reset = await queueReset(db, "owner", ws.id, "owner", { snapshot: snap1, account: accounts1[0]!.id })
  const afterQueue = await fetchTeleproxy({ ifNoneMatch: etagNoReader })
  assert.equal(afterQueue.status, 200)
  const etagQueued = afterQueue.headers.get("etag")!
  assert.match(etagQueued, VALID_STRONG_ETAG, `queued reset ETag must be valid RFC 9110 syntax: ${etagQueued}`)
  assert.notEqual(etagQueued, etagNoReader)
  tracked.reset()
  assert.equal((await fetchTeleproxy({ ifNoneMatch: etagQueued })).status, 304)
  assert.equal(Reflect.get(tracked.sqlite.prepare(tracked.queries[0]!.sql).get(...tracked.queries[0]!.params)!, "accounts"), null)

  await deviceQuota(db, m1, { action: "claim", snapshot: snap1 })
  const afterClaim = await fetchTeleproxy({ ifNoneMatch: etagQueued })
  assert.equal(afterClaim.status, 200)
  const etagRunning = afterClaim.headers.get("etag")!
  assert.match(etagRunning, VALID_STRONG_ETAG)
  assert.notEqual(etagRunning, etagQueued)
  assert.equal((await fetchTeleproxy({ ifNoneMatch: etagRunning })).status, 304)

  await deviceQuota(db, m1, { action: "finish", request: reset.id, report: null, outcome: "not_applied" })
  const afterFinish = await fetchTeleproxy({ ifNoneMatch: etagRunning })
  assert.equal(afterFinish.status, 200)
  const etagFinished = afterFinish.headers.get("etag")!
  assert.match(etagFinished, VALID_STRONG_ETAG)
  assert.notEqual(etagFinished, etagRunning)

  // 7. updatedAt change alone invalidates ETag
  await db.update(teleproxyReports).set({ updatedAt: Date.now() + 5_000 }).where(eq(teleproxyReports.machineId, m1))
  const afterUpdatedAt = await fetchTeleproxy({ ifNoneMatch: etagFinished })
  assert.equal(afterUpdatedAt.status, 200)
  const etagUpdatedAt = afterUpdatedAt.headers.get("etag")!
  assert.notEqual(etagUpdatedAt, etagFinished)

  // 8. New snapshot clears reset and invalidates ETag
  const snap2 = crypto.randomUUID()
  await deviceQuota(db, m1, { action: "report", snapshot: snap2, accounts: accounts1.slice(0, 5) })
  const afterSnap2 = await fetchTeleproxy({ ifNoneMatch: etagUpdatedAt })
  assert.equal(afterSnap2.status, 200)
  const etagSnap2 = afterSnap2.headers.get("etag")!
  assert.notEqual(etagSnap2, etagUpdatedAt)

  // 9. Switching primary machineId (even with same snapshot text!) invalidates ETag
  await deviceQuota(db, m2, { action: "report", snapshot: snap2, accounts: accounts1.slice(0, 1) })
  await setPrimary(db, "owner", ws.id, m2, m1)
  const afterSwitch = await fetchTeleproxy({ ifNoneMatch: etagSnap2 })
  assert.equal(afterSwitch.status, 200)
  const etagM2 = afterSwitch.headers.get("etag")!
  assert.notEqual(etagM2, etagSnap2)

  // 10. 404/403 workspace access precedence MUST run BEFORE 304 (even with matching ETag or *)
  for (const inm of [etagM2, "*"]) {
    assert.equal((await fetchTeleproxy({ userId: "other", ifNoneMatch: inm })).status, 404)
    assert.equal((await fetchTeleproxy({ wsId: "ws_missing", ifNoneMatch: inm })).status, 404)
    assert.equal((await fetchTeleproxy({ users: "", ifNoneMatch: inm })).status, 403)
  }
})

test("skill-library: slim resolve, 1-trip shared LEFT JOIN, target skip, batched withHistory, and skillLog kind filter", async () => {
  const tracked = trackedD1()
  const db = tracked.d1

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "guest", name: "Guest", email: "guest@example.org", emailVerified: true },
    { id: "stranger", name: "Stranger", email: "stranger@example.org", emailVerified: true },
  ])
  const ownerWs = await createWorkspace(db, "owner", "Personal")
  const guestWs = await createWorkspace(db, "guest", "Guest")
  const ownerVerified = { email: "owner@example.org", emailVerified: true, checkOwnership: true }
  const guestVerified = { email: "guest@example.org", emailVerified: true, checkOwnership: true }
  const strangerVerified = { email: "stranger@example.org", emailVerified: true, checkOwnership: true }

  const bigFolder = (step: string, name = "heavy-skill") => ({
    name,
    body: `---\nname: ${name}\ndescription: Large skill ${step}\n---\n` + "b".repeat(40_000),
    files: { "references/big.md": "f".repeat(40_000) },
  })

  // 1. Personal publish batches skill.action via withHistory (no trailing recordHistory RPC!)
  tracked.reset()
  const pub = await skillRequest(db, "owner", ownerWs.id, { action: "publish", ...bigFolder("v1") }, ownerVerified)
  assert.ok("itemId" in pub && typeof pub.itemId === "string")
  const itemId = pub.itemId
  // 2 RPCs total: ensureOwned + batched (insert item + insert history + update history_usage)
  assert.equal(tracked.rpcs, 2, `expected 2 RPCs for new publish with checkOwnership, got ${tracked.rpcs}`)
  const histAfterPub = await historyPage(db, ownerWs.id, v.parse(HistoryQuery, { area: "skills" }))
  assert.equal(histAfterPub.entries.length, 1)
  assert.equal(histAfterPub.entries[0]?.subject, `item:${itemId}`)
  assert.equal(histAfterPub.entries[0]?.label, "heavy-skill")

  // 2. Slim resolve() on managed skill skips files, authorship, and returns 0 bytes for body
  const ownerLib = await skillLibrary(db, "owner", ownerWs.id, ownerVerified)
  tracked.reset()
  const resolvedOwned = await ownerLib.resolve(itemId)
  assert.equal(tracked.rpcs, 1, "resolve(owned) with checkOwnership must be 1 batched RPC")
  const resolveSql = tracked.queries.find(q => /from\s+["`]?items["`]?/i.test(q.sql))!
  assert.doesNotMatch(resolveSql.sql, /\bfiles\b|\bauthorship\b/)
  const rawOwned = tracked.sqlite.prepare(resolveSql.sql).get(...resolveSql.params)
  assert.equal(Reflect.get(rawOwned!, "body"), "", "managed skill body must be empty in slim resolve()")
  assert.equal(resolvedOwned.item.body, "")
  assert.equal(resolvedOwned.item.files, null)

  // show() still loads full release body and files from skill_releases
  const shown = await ownerLib.show(itemId)
  assert.equal(shown.release.body.length, bigFolder("v1").body.length)
  assert.deepEqual(shown.release.files, bigFolder("v1").files)

  // 3. Legacy unmanaged skill (digest IS NULL) still fetches body in resolve(), show(), and manage()
  const legacyBody = "---\nname: legacy-skill\ndescription: Unmanaged\n---\nLegacy instructions"
  const legacy = await saveItem(db, "owner", ownerWs.id, { kind: "skill", name: "legacy-skill", body: legacyBody })
  const resolvedLegacy = await ownerLib.resolve(legacy.id)
  assert.equal(resolvedLegacy.item.digest, null)
  assert.equal(resolvedLegacy.item.body, legacyBody)
  assert.equal((await ownerLib.show(legacy.id)).release.body, legacyBody)
  await ownerLib.manage(resolvedLegacy)
  const resolvedAfterManage = await ownerLib.resolve(legacy.id)
  assert.ok(resolvedAfterManage.item.digest)
  assert.equal(resolvedAfterManage.item.body, "")

  // 4. Shared skill resolves in 1 D1 trip (LEFT JOIN) with 0 body/files bytes, while proposalBase loads original content
  tracked.reset()
  await skillRequest(db, "owner", ownerWs.id, { action: "share", itemId, email: "guest@example.org", role: "propose" }, ownerVerified)
  // 2 RPCs: batched (ownWorkspace + slim resolve) + batched (insert grant + skill.action history)
  assert.equal(tracked.rpcs, 2, `share on managed skill should take 2 RPCs, got ${tracked.rpcs}`)

  const [inv] = (await (await skillLibrary(db, "guest", guestWs.id, guestVerified)).list()).invitations
  assert.ok(inv)
  const accepted = await skillRequest(db, "guest", guestWs.id, { action: "accept", invitationId: inv.id, version: 1 }, guestVerified)
  assert.ok("itemId" in accepted && typeof accepted.itemId === "string")
  const localId = accepted.itemId

  const guestLib = await skillLibrary(db, "guest", guestWs.id, guestVerified)
  tracked.reset()
  const resolvedShared = await guestLib.resolve(localId)
  assert.equal(tracked.rpcs, 1, "shared skill resolve() must take 1 D1 RPC via LEFT JOIN")
  assert.equal(resolvedShared.item.id, localId)
  assert.equal(resolvedShared.original.id, itemId)
  assert.equal(resolvedShared.role, "propose")
  assert.equal(resolvedShared.item.body, "")
  assert.equal(resolvedShared.original.body, "")
  assert.equal(resolvedShared.original.files, null)
  assert.equal("from" in resolvedShared ? resolvedShared.from : null, "owner@example.org")

  // proposalBase loads full original.body and original.files in 1 RPC
  tracked.reset()
  const base = await guestLib.proposalBase(localId)
  assert.equal(tracked.rpcs, 1, "proposalBase() on shared skill must take 1 D1 RPC")
  assert.equal(base.body, bigFolder("v1").body)
  assert.deepEqual(base.files, bigFolder("v1").files)
  assert.equal(base.version, 1)

  // proposalBase on owned skill also returns full body + files
  const ownedBase = await ownerLib.proposalBase(itemId)
  assert.equal(ownedBase.body, bigFolder("v1").body)
  assert.deepEqual(ownedBase.files, bigFolder("v1").files)

  // 5. action: "target" skips resolve() completely and preserves exact error codes (403/404/409)
  const { token: guestMachineToken } = await pairComputer(tracked.baseDb, "guest", guestWs.id, "Laptop")
  const guestMachine = await machineFromToken(db, `Bearer ${guestMachineToken}`)
  // Before sync with skillTargets/skillFiles -> 409
  await assert.rejects(
    skillRequest(db, "guest", guestWs.id, { action: "target", itemId: localId, machineId: guestMachine.id, agent: "claude", enabled: true }, guestVerified),
    { status: 409 },
  )
  // Sync with skillTargets: true, skillFiles: false -> 409 for folder skill
  await deviceSync(db, guestMachine, { since: -1, applied: -1, skillTargets: true, skillFiles: false })
  await assert.rejects(
    skillRequest(db, "guest", guestWs.id, { action: "target", itemId: localId, machineId: guestMachine.id, agent: "claude", enabled: true }, guestVerified),
    { status: 409 },
  )
  // Sync with skillTargets: true, skillFiles: true -> succeeds WITHOUT calling resolve()!
  await deviceSync(db, guestMachine, { since: -1, applied: -1, skillTargets: true, skillFiles: true, connectionTargets: true, agentFiles: [] })
  const instruction = await saveItem(db, "guest", guestWs.id, { kind: "instruction", name: "Notes", body: "Always test" })
  const connection = await saveItem(db, "guest", guestWs.id, { kind: "connection", name: "Docs", body: "https://docs.example" })
  const targets = () => db.select().from(skillExclusions).where(eq(skillExclusions.machineId, guestMachine.id))
  const before = await targets()
  for (const { id: itemId } of [instruction, connection]) {
    await assert.rejects(
      skillRequest(db, "guest", guestWs.id, { action: "target", itemId, machineId: guestMachine.id, agent: "claude", enabled: false }, guestVerified),
      { status: 404 },
    )
    assert.deepEqual(await targets(), before)
  }
  tracked.reset()
  const targetRes = await skillRequest(
    db, "guest", guestWs.id,
    { action: "target", itemId: localId, machineId: guestMachine.id, agent: "claude", enabled: true },
    guestVerified,
  )
  assert.deepEqual(targetRes, { ok: true, itemId: localId })
  assert.ok(!tracked.queries.some(q => /skill_grants/.test(q.sql)), "action: target must skip resolve() / skill_grants query")
  // Stranger -> 404, missing item -> 404, empty itemId -> 403
  await assert.rejects(
    skillRequest(db, "stranger", guestWs.id, { action: "target", itemId: localId, machineId: guestMachine.id, agent: "claude", enabled: true }, strangerVerified),
    { status: 404 },
  )
  await assert.rejects(
    skillRequest(db, "guest", guestWs.id, { action: "target", itemId: "it_missing", machineId: guestMachine.id, agent: "claude", enabled: true }, guestVerified),
    { status: 404 },
  )
  await assert.rejects(
    skillRequest(db, "guest", guestWs.id, { action: "target", itemId: "", machineId: guestMachine.id, agent: "claude", enabled: true }, guestVerified),
    { status: 403 },
  )

  // 6. Personal writes batch skill.action into withHistory; stale writes leave no history; org skills leave no workspace history
  const skillHistCount = async (wsId: string) =>
    (await historyPage(db, wsId, v.parse(HistoryQuery, { area: "skills" }))).entries.length

  const beforeStale = await skillHistCount(ownerWs.id)
  await assert.rejects(
    skillRequest(db, "owner", ownerWs.id, { action: "publish", itemId, version: 99, ...bigFolder("stale") }, ownerVerified),
    { status: 409 },
  )
  assert.equal(await skillHistCount(ownerWs.id), beforeStale, "stale update must not record skill.action")

  // Propose -> review -> rollback -> visibility on/off -> revoke all batch history with their write
  tracked.reset()
  await skillRequest(db, "guest", guestWs.id, { action: "propose", itemId: localId, version: 1, ...bigFolder("v2") }, guestVerified)
  // 2 RPCs: batched (ownWorkspace + slim resolve) + batched (insert proposal + skill.action history)
  assert.equal(tracked.rpcs, 2, `propose should take 2 RPCs, got ${tracked.rpcs}`)

  const [proposal] = (await ownerLib.show(itemId)).proposals
  assert.ok(proposal)
  await skillRequest(db, "owner", ownerWs.id, { action: "review", itemId, proposalId: proposal.id, approve: true }, ownerVerified)
  tracked.reset()
  await skillRequest(db, "guest", guestWs.id, { action: "update", itemId: localId, version: 2, following: false }, guestVerified)
  // 2 RPCs: batched (ownWorkspace + slim resolve) + batched (copy the release into the item + skill.action history)
  assert.equal(tracked.rpcs, 2, `update should take 2 RPCs, got ${tracked.rpcs}`)
  await skillRequest(db, "owner", ownerWs.id, { action: "visibility", itemId, version: 2, public: true }, ownerVerified)
  tracked.reset()
  await skillRequest(db, "owner", ownerWs.id, { action: "revoke", itemId, grantId: inv.id }, ownerVerified)
  assert.equal(tracked.rpcs, 2, `revoke should take 2 RPCs, got ${tracked.rpcs}`)
  tracked.reset()
  await skillRequest(db, "guest", guestWs.id, { action: "install", name: "heavy-skill", version: 2 }, guestVerified)
  // 2 RPCs: batched (ownWorkspace + publicReleases) + batched (insert item + skill.action history)
  assert.equal(tracked.rpcs, 2, `install should take 2 RPCs, got ${tracked.rpcs}`)
  tracked.reset()
  await skillRequest(db, "owner", ownerWs.id, { action: "rollback", itemId, version: 2, restore: 1 }, ownerVerified)
  // 3 RPCs: batched (ownWorkspace + slim resolve) + skillRelease + batched (update item + skill.action history)
  assert.equal(tracked.rpcs, 3, `rollback should take 3 RPCs, got ${tracked.rpcs}`)
  tracked.reset()
  await skillRequest(db, "owner", ownerWs.id, { action: "visibility", itemId, version: 2, public: false }, ownerVerified)
  assert.equal(tracked.rpcs, 2, `visibility off should take 2 RPCs, got ${tracked.rpcs}`)

  const ownerSkillEvents = (await historyPage(db, ownerWs.id, v.parse(HistoryQuery, { area: "skills" }))).entries
  assert.deepEqual(
    ownerSkillEvents.map(e => e.text).toSorted(),
    ["Publish", "Review", "Revoke", "Rollback v2", "Share", "Visibility v2", "Visibility v2"].toSorted(),
  )
  const guestSkillEvents = (await historyPage(db, guestWs.id, v.parse(HistoryQuery, { area: "skills" }))).entries
  assert.deepEqual(
    guestSkillEvents.map(e => e.text).toSorted(),
    ["Accept v1", "Install v2", "Propose v1", "Update v2"].toSorted(),
  )

  // Organization skill write does NOT write skill.action into workspace history
  await organizationSkills(db, "owner", ownerWs.id, "owner@example.org", true, { action: "publish", ...bigFolder("org", "org-skill") })
  assert.equal(await skillHistCount(ownerWs.id), ownerSkillEvents.length)

  // 7. skillLog filters items by kind = 'skill' so non-skill items don't probe skill_activity_item
  await saveItem(db, "owner", ownerWs.id, { kind: "connection", name: "ConnA", body: "https://a.example" })
  await saveItem(db, "owner", ownerWs.id, { kind: "instruction", name: "InstA", body: "Always test" })
  tracked.reset()
  const log = await skillLog(db, "owner", ownerWs.id)
  assert.ok(log.events.length > 0)
  const logQuery = tracked.queries.find(q => q.sql.includes('"skill_activity"'))!
  assert.match(logQuery.sql, /"items"\."kind"\s*=\s*\?/, "skillLog must filter items.kind = 'skill'")
  assert.ok(logQuery.params.includes("skill"), "skillLog must bind 'skill' for items.kind")
  const logPlan = tracked.sqlite.prepare(`EXPLAIN QUERY PLAN ${logQuery.sql}`).all(...logQuery.params)
    .map(r => String(Reflect.get(r, "detail"))).join(" | ")
  assert.match(logPlan, /workspace_id=\? AND kind=\?/, `skillLog must seek items by (workspace_id, kind): ${logPlan}`)
})
