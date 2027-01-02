import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { defineHandler } from "h3"
import { eq } from "drizzle-orm"
import { user } from "../server/databases/default/auth.ts"
import { directLimitations, everyplaceMachines, everyplaceUsage, skillActivity, skillProposals } from "../server/databases/default/everyplace.ts"
import { history } from "../server/databases/default/history.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp } from "../server/utils/agent-mcp.ts"
import { createWorkspace, getWorkspace, machineFromToken, saveItem, type Db } from "../server/utils/everyplace.ts"
import { deviceLimitationsResponse, fleetCounts, fleetLimitationsResponse, saveLimitationsFromToken, workspaceLimitations } from "../server/utils/limitations.ts"
import { skillLibrary } from "../server/utils/skill-library.ts"
import { scanModelSummary, scanPluginSummary, scanSkillSummary, setAgentUsageAccess, workspaceUsageResponse } from "../server/utils/usage.ts"
import { limitationReport } from "../cli/src/usage/limitations.mjs"
import { pairComputer, testDb, byId } from "./helpers.ts"

function getSqlText(item: unknown): string | undefined {
  if (!item || typeof item !== "object" || !("toSQL" in item) || typeof item.toSQL !== "function") return undefined
  const built: unknown = item.toSQL()
  if (!built || typeof built !== "object" || !("sql" in built) || typeof built.sql !== "string") return undefined
  return built.sql
}

function trackedD1() {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = db.$client
  const batchSizes: number[] = []
  const d1: Db = Object.create(db, {
    batch: {
      async value(items: unknown[]) {
        batchSizes.push(items.length)
        const out = []
        for (const item of items) {
          const querySql = getSqlText(item)
          const names = querySql ? sqlite.prepare(querySql).columns().map(col => col.name) : []
          assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], querySql)
          out.push(await item)
        }
        return out
      },
    },
  })
  const reset = () => {
    logged.length = 0
    batchSizes.length = 0
  }
  const rpcs = () => logged.length - batchSizes.reduce((sum, n) => sum + n, 0) + batchSizes.length
  return { db, d1, sqlite, logged, batchSizes, reset, rpcs }
}

function formatUtcDay(baseMs: number, daysAgo: number) {
  return new Date(baseMs - daysAgo * 86_400_000).toISOString().slice(0, 10)
}

function seedUsageRows(sqlite: DatabaseSync, machineIds: readonly string[], now: number, totalRows: number) {
  const ins = sqlite.prepare("INSERT INTO usage_days (machine_id, day, updated_at, rows) VALUES (?, ?, ?, ?)")
  let inserted = 0
  for (let m = 0; m < machineIds.length && inserted < totalRows; m++) {
    const machineId = machineIds[m]!
    for (let d = 0; d < 90 && inserted < totalRows; d++) {
      const day = formatUtcDay(now, d)
      const updatedAt = Date.parse(day + "T12:00:00Z") + m * 1000 + d
      let rowsJson: string
      if (inserted === 0) {
        // Pretty-printed JSON with whitespace + nested tokens
        rowsJson = `[\n  { "kind": "skill", "name": "alpha", "server": "", "calls": 3, "errors": 1 },\n  { "kind": "model", "source": "claude", "name": "claude-sonnet-4-5", "server": "", "calls": 2, "errors": 0, "tokens": { "input": 10 } }\n]`
      } else if (inserted === 1) {
        // Escaped unicode / quotes
        rowsJson = '[{"kind":"skill","name":"\\u0061lpha","server":"","calls":2,"errors":0},{"kind":"mcp","name":"find","server":"git\\u0068ub","calls":4,"errors":1},{"kind":"model","name":"gpt-5.4","calls":1,"errors":0,"tokens":{"input":5}}]'
      } else if (inserted === 2) {
        rowsJson = "[]"
      } else if (inserted === 3) {
        rowsJson = "[ ]"
      } else {
        const skillName = `skill-${inserted % 7}`
        const modelName = `model-${inserted % 5}`
        const serverName = inserted % 3 === 0 ? "github" : "linear"
        rowsJson = JSON.stringify([
          { kind: "skill", name: skillName, server: "", calls: (inserted % 5) + 1, errors: inserted % 2, timed: 1, durationMs: 50 },
          { kind: "mcp", name: "query", server: serverName, calls: (inserted % 4) + 1, errors: inserted % 3 === 0 ? 1 : 0, timed: 1, durationMs: 30 },
          { kind: "model", source: "codex", name: modelName, server: "", calls: 1, errors: 0, timed: 0, durationMs: 0, tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 } },
        ])
      }
      ins.run(machineId, day, updatedAt, rowsJson)
      inserted++
    }
  }
  assert.equal(inserted, totalRows)
}

test("90-day usage V8 fast scan: exact body & weak ETag parity at 0, 300 (V8), and 301 (SQL fallback), plus 1-machine & conditional requests", async () => {
  const { d1, sqlite, logged, batchSizes, reset, rpcs } = trackedD1()
  const now = Date.parse("2026-12-20T12:00:00Z")
  const ws = await createWorkspace(d1, "owner", "Usage90")
  const machines: string[] = []
  for (let i = 0; i < 4; i++) {
    machines.push((await pairComputer(d1, "owner", ws.id, `Box-${i}`)).machineId)
  }

  // 1. Empty workspace (0 rows): 1 RTT for cold 90d skills, models, plugin; 304 on repeat; stale ETag returns 200
  for (const req of [
    { summary: "skills" as const, days: 90 as const },
    { summary: "models" as const, days: 90 as const },
    { summary: "plugin" as const, days: 90 as const, kind: "skill" as const, names: ["alpha"] },
    { summary: "plugin" as const, days: 90 as const, kind: "skill" as const, names: [] },
  ]) {
    reset()
    const cold = await workspaceUsageResponse(d1, "owner", ws.id, req, null, now)
    assert.equal(cold.status, 200)
    assert.equal(rpcs(), 1)
    const hit = await workspaceUsageResponse(d1, "owner", ws.id, req, cold.etag, now)
    assert.equal(hit.status, 304)
    assert.equal(hit.etag, cold.etag)
    const miss = await workspaceUsageResponse(d1, "owner", ws.id, req, 'W/"stale"', now)
    assert.equal(miss.status, 200)
    assert.equal(miss.etag, cold.etag)
    assert.equal(JSON.stringify("body" in miss ? miss.body : null), JSON.stringify("body" in cold ? cold.body : null))
  }

  // 2. Exact boundary: count = 300 (V8 fast path in 1 RTT)
  seedUsageRows(sqlite, machines, now, 300)
  const raw300 = sqlite.prepare("SELECT machine_id AS machineId, day, updated_at AS updatedAt, rows FROM usage_days").all()
    .map(r => ({ machineId: String(r.machineId), day: String(r.day), updatedAt: Number(r.updatedAt), rows: String(r.rows) }))
  assert.equal(raw300.length, 300)

  const checkBoundary = async (expectedCount: number, expectV8OnMiss: boolean) => {
    const cases = [
      { label: "skills-90d", req: { summary: "skills" as const, days: 90 as const } },
      { label: "models-90d", req: { summary: "models" as const, days: 90 as const } },
      { label: "plugin-skill-90d", req: { summary: "plugin" as const, days: 90 as const, kind: "skill" as const, names: ["alpha", "skill-0", "skill-3"] } },
      { label: "plugin-mcp-90d", req: { summary: "plugin" as const, days: 90 as const, kind: "mcp" as const, names: ["github"] } },
      { label: "plugin-empty-names-90d", req: { summary: "plugin" as const, days: 90 as const, kind: "skill" as const, names: [] } },
    ]
    const allRaw = sqlite.prepare("SELECT machine_id AS machineId, day, updated_at AS updatedAt, rows FROM usage_days").all()
      .map(r => ({ machineId: String(r.machineId), day: String(r.day), updatedAt: Number(r.updatedAt), rows: String(r.rows) }))
    assert.equal(allRaw.length, expectedCount)

    for (const { label, req } of cases) {
      reset()
      const cold = await workspaceUsageResponse(d1, "owner", ws.id, req, null, now)
      assert.equal(cold.status, 200, label)
      assert.equal(rpcs(), 1, `${label} cold must be 1 D1 RTT`)
      assert.equal(batchSizes.length, 1, `${label} cold must use 1 batch`)

      // When count > 300, verify rawSnapshots statement in the batch returned 0 rows!
      if (expectedCount > 300 && !(req.summary === "plugin" && req.names?.length === 0)) {
        const rawQuery = logged.find(q => q.sql.includes('"usage_days"."rows"') && !q.sql.includes("json_each"))
        assert.ok(rawQuery, `${label} should include gated rawSnapshots query`)
        const bound = rawQuery.params.map(p => (typeof p === "string" || typeof p === "number" || p === null ? p : String(p)))
        const returned = sqlite.prepare(rawQuery.sql).all(...bound)
        assert.equal(returned.length, 0, `${label} must transfer 0 raw rows when count=${expectedCount}`)
      }

      // Compute reference body using V8 scanners on allRaw
      let expectedBody: unknown
      if (req.summary === "skills") expectedBody = scanSkillSummary(allRaw)
      else if (req.summary === "models") expectedBody = { models: scanModelSummary(allRaw) }
      else expectedBody = { days: scanPluginSummary(allRaw, req.kind, req.names) }

      assert.equal(JSON.stringify("body" in cold ? cold.body : null), JSON.stringify(expectedBody), `${label} byte-for-byte body parity at count=${expectedCount}`)

      // 304 hit
      reset()
      const hit = await workspaceUsageResponse(d1, "owner", ws.id, req, cold.etag, now)
      assert.equal(hit.status, 304, `${label} 304 hit at count=${expectedCount}`)
      assert.equal(hit.etag, cold.etag)
      assert.equal(rpcs(), 1)

      // Stale ETag miss: exact body & weak ETag parity + right execution path
      reset()
      const miss = await workspaceUsageResponse(d1, "owner", ws.id, req, 'W/"old-etag"', now)
      assert.equal(miss.status, 200, `${label} stale ETag miss at count=${expectedCount}`)
      assert.equal(miss.etag, cold.etag, `${label} weak ETag parity between cold and miss at count=${expectedCount}`)
      assert.equal(JSON.stringify("body" in miss ? miss.body : null), JSON.stringify(expectedBody), `${label} miss body parity at count=${expectedCount}`)
      if (!(req.summary === "plugin" && req.names?.length === 0)) {
        const usedJsonEach = logged.some(q => q.sql.includes("json_each"))
        assert.equal(usedJsonEach, !expectV8OnMiss, `${label} miss path json_each=${usedJsonEach} at count=${expectedCount}`)
      }
    }
  }

  await checkBoundary(300, true)

  // 1-machine scope on 90d skills: direct 1-RTT 2-statement batch (no json_each, no count gate)
  reset()
  const singleMachine = await workspaceUsageResponse(d1, "owner", ws.id, { summary: "skills", days: 90, machineId: machines[0] }, null, now)
  assert.equal(singleMachine.status, 200)
  assert.equal(rpcs(), 1)
  assert.deepEqual(batchSizes, [2])
  assert.equal(logged.some(q => q.sql.includes("json_each")), false)
  const m0Raw = raw300.filter(r => r.machineId === machines[0])
  assert.equal(JSON.stringify("body" in singleMachine ? singleMachine.body : null), JSON.stringify(scanSkillSummary(m0Raw)))

  // 3. Exact boundary: add 1 row -> count = 301 (SQL fallback path in 1 RTT, 0 raw rows transferred)
  sqlite.prepare("INSERT INTO usage_days (machine_id, day, updated_at, rows) VALUES (?, ?, ?, ?)")
    .run(machines[3]!, formatUtcDay(now, 30), now + 5000, JSON.stringify([
      { kind: "skill", name: "boundary-301", server: "", calls: 9, errors: 1, timed: 1, durationMs: 20 },
      { kind: "mcp", name: "query", server: "github", calls: 7, errors: 0, timed: 1, durationMs: 10 },
      { kind: "model", source: "claude", name: "z-boundary-model", server: "", calls: 1, errors: 0, timed: 0, durationMs: 0, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    ]))
  assert.equal((await d1.select().from(everyplaceUsage)).length, 301)

  await checkBoundary(301, false)

  // Stranger still gets 404 on both cold and conditional requests
  await assert.rejects(workspaceUsageResponse(d1, "stranger", ws.id, { summary: "models", days: 90 }, null, now), { status: 404 })
  await assert.rejects(workspaceUsageResponse(d1, "stranger", ws.id, { summary: "models", days: 90 }, 'W/"x"', now), { status: 404 })
})

test("limitations raw-string pre-filter: skips JSON.parse on non-matching/empty days, handles \\uXXXX escapes, and matches parsed aggregation everywhere", async () => {
  const { d1, sqlite } = trackedD1()
  const now = Date.parse("2026-12-20T12:00:00Z")
  const ws = await createWorkspace(d1, "owner", "LimPerf")
  await setAgentAccess(d1, "owner", ws.id, "read")
  await setAgentUsageAccess(d1, "owner", ws.id, true)
  const laptop = await pairComputer(d1, "owner", ws.id, "Laptop")
  const office = await pairComputer(d1, "owner", ws.id, "Office")

  const ins = sqlite.prepare("INSERT INTO limitation_days (machine_id, day, updated_at, rows) VALUES (?, ?, ?, ?)")
  // Day 0: standard compact rows
  ins.run(laptop.machineId, "2026-12-20", now, JSON.stringify([
    { server: "drop", tool: "publish", feedback_type: "issue", reports: 3, completed: 1, blocked: 2 },
    { server: "linear", tool: "list", feedback_type: "missing_capability", reports: 2, completed: 2, blocked: 0 },
  ]))
  // Day 1: \uXXXX-escaped server and tool names ("drop" -> "dr\u006fp", "publish" -> "pub\u006cish")
  ins.run(laptop.machineId, "2026-12-19", now - 1000,
    '[{"server":"dr\\u006fp","tool":"pub\\u006cish","feedback_type":"issue","reports":4,"completed":2,"blocked":1},{"server":"github","tool":"pr\\u005fmerge","feedback_type":"praise","reports":1,"completed":1,"blocked":0}]')
  // Day 2: empty "[]"
  ins.run(laptop.machineId, "2026-12-18", now - 2000, "[]")
  // Day 3: whitespace empty "[ ]"
  ins.run(office.machineId, "2026-12-20", now - 3000, "[ ]")
  // Days 4..28 on office: unrelated servers (should skip JSON.parse when filtering by server="drop" or tool="publish")
  for (let d = 1; d <= 25; d++) {
    const day = formatUtcDay(now, d)
    ins.run(office.machineId, day, now - d * 10_000, JSON.stringify([
      { server: "slack", tool: `post_${d}`, feedback_type: "issue", reports: 1, completed: 0, blocked: 1 },
      { server: "notion", tool: `search_${d}`, feedback_type: "missing_capability", reports: 2, completed: 1, blocked: 0 },
    ]))
  }

  // Build parsed snapshots for reference comparison
  const rawDbRows = sqlite.prepare(`
    SELECT m.id AS machineId, m.name AS machineName, l.day, l.rows, l.updated_at AS updatedAt
    FROM machines m LEFT JOIN limitation_days l ON l.machine_id = m.id
    WHERE m.workspace_id = ? AND m.skills_only = 0
  `).all(ws.id)
  const rawSnapshots = rawDbRows.map(r => ({
    machineId: String(r.machineId),
    machineName: String(r.machineName),
    day: r.day === null ? null : String(r.day),
    rows: r.rows === null ? null : String(r.rows),
    updatedAt: r.updatedAt === null ? null : Number(r.updatedAt),
    complete: r.day !== null,
  }))
  const parsedSnapshots = rawSnapshots.map(s => ({
    ...s,
    rows: s.rows ? JSON.parse(s.rows) : [],
  }))

  // Verify exact parity across unfiltered, server-filtered, tool-filtered, server+tool, escaped \uXXXX, and empty-string snapshot
  const filterCases = [
    { days: 30 as const },
    { days: 30 as const, server: "drop" },
    { days: 30 as const, tool: "publish" },
    { days: 30 as const, server: "drop", tool: "publish" },
    { days: 30 as const, server: "github", tool: "pr_merge" },
    { days: 30 as const, server: "nonexistent" },
    { days: 30 as const, tool: "nonexistent" },
  ]
  for (const query of filterCases) {
    const actual = limitationReport(rawSnapshots, [], query, 2, now)
    const expected = limitationReport(parsedSnapshots, [], query, 2, now)
    assert.deepEqual(actual, expected, `limitationReport parity failed for ${JSON.stringify(query)}`)
  }
  // Empty string "" raw row does not crash and matches []
  assert.deepEqual(
    limitationReport([{ machineId: "m1", machineName: "A", day: "2026-12-20", rows: "", updatedAt: now, complete: true }], [], { days: 7 }, 1, now),
    limitationReport([{ machineId: "m1", machineName: "A", day: "2026-12-20", rows: [], updatedAt: now, complete: true }], [], { days: 7 }, 1, now),
  )

  // Verify JSON.parse is actually skipped on non-matching days and "[]" days
  const origParse = JSON.parse
  let parseCalls = 0
  JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    parseCalls++
    return origParse(text, reviver)
  })
  try {
    // Only 2 days match "drop" (day 0 compact + day 1 \u006f escape); 27 other days must be skipped!
    const filtered = limitationReport(rawSnapshots, [], { days: 30, server: "drop", tool: "publish" }, 2, now)
    assert.equal(filtered.rows.length, 1)
    assert.equal(filtered.rows[0].reports, 7) // 3 + 4 from escaped row!
    assert.equal(parseCalls, 2)
  } finally {
    JSON.parse = origParse
  }

  // Verify parity across deviceLimitationsResponse, fleetLimitationsResponse, fleetCounts, and workspaceLimitations
  for (const query of [
    { days: 30 as const },
    { days: 30 as const, server: "drop" },
    { days: 30 as const, tool: "publish" },
    { days: 30 as const, server: "drop", tool: "publish" },
    { days: 30 as const, server: "github", tool: "pr_merge" },
    { days: 30 as const, machineId: laptop.machineId, server: "drop" },
  ]) {
    const dev = await deviceLimitationsResponse(d1, `Bearer ${laptop.token}`, query, null, now)
    const fleetConsole = await fleetLimitationsResponse(d1, "owner", ws.id, query, "console", null, now)
    const fleetOauth = await fleetLimitationsResponse(d1, "owner", ws.id, query, "oauth", null, now)
    const counts = await fleetCounts(d1, ws.id, query, now)
    assert.equal(dev.status, 200)
    assert.equal(fleetConsole.status, 200)
    assert.equal(fleetOauth.status, 200)
    assert.deepEqual(dev.body, fleetConsole.body)
    assert.deepEqual(dev.body, fleetOauth.body)
    assert.deepEqual(dev.body, counts)
    // 304 hit & stale ETag miss
    assert.equal((await deviceLimitationsResponse(d1, `Bearer ${laptop.token}`, query, dev.etag, now)).status, 304)
    assert.equal((await fleetLimitationsResponse(d1, "owner", ws.id, query, "console", fleetConsole.etag, now)).status, 304)
    const devMiss = await deviceLimitationsResponse(d1, `Bearer ${laptop.token}`, query, 'W/"stale"', now)
    assert.equal(devMiss.status, 200)
    assert.equal(devMiss.etag, dev.etag)
    assert.deepEqual(devMiss.body, dev.body)
  }

  const wsLim = await workspaceLimitations(d1, "owner", { id: ws.id, days: 30, server: "drop" }, now)
  assert.equal(wsLim.rows.length, 1)
  assert.equal(wsLim.rows[0].reports, 7)

  // Ensure saveLimitations still works end-to-end with raw TEXT readback
  await saveLimitationsFromToken(d1, byId(laptop.machineId), {
    day: "2026-12-17",
    updatedAt: now,
    limitations: { version: 1, rows: [{ server: "drop", tool: "publish", feedback_type: "issue", reports: 1, completed: 1, blocked: 0 }] },
  }, now)
  const afterSave = await fleetLimitationsResponse(d1, "owner", ws.id, { days: 30, server: "drop" }, "console", null, now)
  assert.equal(afterSave.status, 200)
  assert.equal(afterSave.body.rows[0].reports, 8)
})

test("MCP publish/report D1 RTT cuts: report_limitation (1), get_agent_settings (1), run_doctor (1), propose_skill (2), update_skill with files (2)", async () => {
  const { db, d1, logged, reset, rpcs } = trackedD1()
  await d1.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "guest", name: "Guest", email: "guest@example.org", emailVerified: true },
    { id: "no-publish", name: "Reader", email: "reader@example.org", emailVerified: true },
  ])

  const ws = await createWorkspace(d1, "owner", "Main")
  const readOnlyWs = await createWorkspace(d1, "owner", "ReadOnly")
  const offWs = await createWorkspace(d1, "owner", "Off")
  const noUsageWs = await createWorkspace(d1, "owner", "NoUsage")
  const emptyWs = await createWorkspace(d1, "owner", "EmptyPublish")
  const guestWs = await createWorkspace(d1, "guest", "Guest")
  const readerWs = await createWorkspace(d1, "no-publish", "ReaderSpace")

  await setAgentAccess(d1, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1, "owner", ws.id, true)
  await setAgentAccess(d1, "owner", readOnlyWs.id, "read")
  await setAgentUsageAccess(d1, "owner", readOnlyWs.id, true)
  await setAgentAccess(d1, "owner", noUsageWs.id, "publish")
  await setAgentAccess(d1, "owner", emptyWs.id, "publish")
  await setAgentAccess(d1, "guest", guestWs.id, "publish")
  await setAgentAccess(d1, "no-publish", readerWs.id, "read")
  await setAgentUsageAccess(d1, "no-publish", readerWs.id, true)

  const laptop = await pairComputer(d1, "owner", ws.id, "Laptop")
  const roBox = await pairComputer(d1, "owner", readOnlyWs.id, "ReadOnlyBox")
  const offBox = await pairComputer(d1, "owner", offWs.id, "OffBox")

  const settingsItem = await saveItem(d1, "owner", ws.id, {
    kind: "script",
    name: "agent-settings.json",
    body: JSON.stringify({ laptop: { codex: { model_reasoning_effort: "high" } } }, null, 2) + "\n",
  })

  const makeClient = (callerUser: { id: string; email?: string; emailVerified?: boolean }) => {
    const handler = defineHandler(agentMcp(d1, { user: callerUser, scopes: [], clientId: "test", clientName: "test" }))
    return async (name: string, args: Record<string, unknown>) => {
      const res = await handler.fetch(new Request("https://example.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }))
      assert.equal(res.status, 200)
      const msg: unknown = await res.json()
      assert.ok(msg && typeof msg === "object")
      if ("error" in msg && msg.error && typeof msg.error === "object" && "message" in msg.error) {
        return { protocolError: String(msg.error.message), isError: true, text: "" }
      }
      assert.ok("result" in msg && msg.result && typeof msg.result === "object")
      const result = msg.result
      assert.ok("content" in result && Array.isArray(result.content))
      return {
        protocolError: null,
        isError: "isError" in result && result.isError === true,
        text: String(result.content[0]?.text ?? ""),
      }
    }
  }

  const ownerCall = makeClient({ id: "owner", email: "owner@example.org", emailVerified: true })
  const ownerNoEmailCall = makeClient({ id: "owner" })
  const guestCall = makeClient({ id: "guest", email: "guest@example.org", emailVerified: true })
  const readerCall = makeClient({ id: "no-publish", email: "reader@example.org", emailVerified: true })

  // 1. report_limitation: 1 D1 RTT on happy path + exact error/authorization semantics
  const reportArgs = { feedback_type: "issue", tool_name: "drop.publish", summary: "Slow upload", details: "Retried", task_completed: true }
  reset()
  const repOk = await ownerCall("report_limitation", { id: ws.id, ...reportArgs })
  assert.equal(repOk.isError, false, repOk.text)
  assert.deepEqual(JSON.parse(repOk.text), { stored: true })
  assert.equal(rpcs(), 1, "report_limitation must take 1 D1 RTT")

  const reportsBeforeErr = (await d1.select().from(directLimitations)).length
  for (const [label, badId] of [["read-only", readOnlyWs.id], ["no-usage", noUsageWs.id], ["stranger", guestWs.id], ["missing", "ws_missing"]] as const) {
    reset()
    const bad = await ownerCall("report_limitation", { id: badId, ...reportArgs })
    assert.equal(bad.protocolError, null, label)
    assert.equal(bad.isError, true, label)
    assert.match(bad.text, /Select a profile with publish and usage access/, label)
    assert.equal(rpcs(), 1, `report_limitation error (${label}) must take 1 D1 RTT`)
  }
  const repUnauth = await readerCall("report_limitation", { id: readerWs.id, ...reportArgs })
  assert.match(repUnauth.protocolError ?? "", /Unknown tool/)
  const repSecret = await ownerCall("report_limitation", { id: ws.id, ...reportArgs, details: "account_id=secret12345" })
  assert.equal(repSecret.isError, true)
  assert.equal((await d1.select().from(directLimitations)).length, reportsBeforeErr)

  // 2. get_agent_settings: 1 D1 RTT on happy path, error paths, and direct agentLibrary
  reset()
  const settingsOk = await ownerCall("get_agent_settings", { id: ws.id })
  assert.equal(settingsOk.isError, false, settingsOk.text)
  const parsedSettings: unknown = JSON.parse(settingsOk.text)
  assert.ok(parsedSettings && typeof parsedSettings === "object")
  assert.deepEqual(Object.keys(parsedSettings).sort(), ["body", "id", "name", "version"])
  assert.equal("id" in parsedSettings && parsedSettings.id, settingsItem.id)
  assert.equal(rpcs(), 1, "get_agent_settings must take 1 D1 RTT")

  reset()
  const directSettings = await agentLibrary(d1, "owner").settings(ws.id)
  assert.equal(directSettings.id, settingsItem.id)
  assert.equal(rpcs(), 1, "direct agentLibrary.settings must take 1 D1 RTT")

  reset()
  const settingsMissingScript = await ownerCall("get_agent_settings", { id: emptyWs.id })
  assert.equal(settingsMissingScript.isError, true)
  assert.match(settingsMissingScript.text, /This profile has no agent-settings\.json/)
  assert.equal(rpcs(), 1)

  reset()
  const settingsRo = await ownerCall("get_agent_settings", { id: readOnlyWs.id })
  assert.equal(settingsRo.isError, true)
  assert.match(settingsRo.text, /Nothing changed.*Read and publish/)
  assert.equal(rpcs(), 1)

  reset()
  const settingsStranger = await ownerCall("get_agent_settings", { id: guestWs.id })
  assert.equal(settingsStranger.isError, true)
  assert.match(settingsStranger.text, /No profile with that id/)
  assert.equal(rpcs(), 1)

  reset()
  const settingsNoPublish = await readerCall("get_agent_settings", { id: readerWs.id })
  assert.match(settingsNoPublish.protocolError ?? "", /Unknown tool/)
  assert.equal(rpcs(), 1)

  // 3. run_doctor: 1 D1 RTT on happy path (with and without computers) + 0 writes on denied/stranger/unauthorized
  reset()
  const docOk = await ownerCall("run_doctor", { id: ws.id })
  assert.equal(docOk.isError, false, docOk.text)
  const docBody = JSON.parse(docOk.text)
  assert.equal(docBody.computers, 1)
  assert.equal(rpcs(), 1, "run_doctor must take 1 D1 RTT")
  assert.equal((await machineFromToken(d1, `Bearer ${laptop.token}`)).doctor?.id, docBody.id)

  // Verify history recording sequentially on node-sqlite (where db.run is eager rather than D1-batched)
  const seqHandler = defineHandler(agentMcp(db, {
    user: { id: "owner", email: "owner@example.org", emailVerified: true },
    scopes: [], clientId: "test", clientName: "test",
  }))
  const seqDocRes = await seqHandler.fetch(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_doctor", arguments: { id: ws.id } } }),
  }))
  assert.equal(seqDocRes.status, 200)
  const docHistory = await db.select().from(history).where(eq(history.workspaceId, ws.id))
  assert.ok(docHistory.some(h => h.type === "machine.doctor.requested" && h.actor === "agent:test"))

  reset()
  const docEmpty = await ownerCall("run_doctor", { id: emptyWs.id })
  assert.equal(docEmpty.isError, false, docEmpty.text)
  assert.equal(JSON.parse(docEmpty.text).computers, 0)
  assert.equal(rpcs(), 1, "run_doctor on 0-computer publish profile must take 1 D1 RTT")

  const histCountBefore = (await d1.select().from(history)).length
  for (const [label, targetId, expected] of [
    ["read-only", readOnlyWs.id, /Publish access required/],
    ["off", offWs.id, /Publish access required/],
    ["stranger", guestWs.id, /No profile with that id/],
    ["missing", "ws_missing", /No profile with that id/],
  ] as const) {
    reset()
    const denied = await ownerCall("run_doctor", { id: targetId })
    assert.equal(denied.protocolError, null, label)
    assert.equal(denied.isError, true, label)
    assert.match(denied.text, expected, label)
    assert.equal(rpcs(), 1, `run_doctor error (${label}) must take 1 D1 RTT`)
  }
  reset()
  const docNoPublish = await readerCall("run_doctor", { id: readerWs.id })
  assert.match(docNoPublish.protocolError ?? "", /Unknown tool/)
  assert.equal(rpcs(), 1)

  // Verify 0 writes on unauthorized workspaces
  const [roMachine] = await d1.select({ doctor: everyplaceMachines.doctor }).from(everyplaceMachines).where(eq(everyplaceMachines.id, roBox.machineId))
  const [offMachine] = await d1.select({ doctor: everyplaceMachines.doctor }).from(everyplaceMachines).where(eq(everyplaceMachines.id, offBox.machineId))
  assert.equal(roMachine?.doctor, null)
  assert.equal(offMachine?.doctor, null)
  assert.equal((await d1.select().from(history)).length, histCountBefore)

  // 4. propose_skill & update_skill with files: 2 D1 RTTs each, 1 items read, design-sheet preserved, shared skill & error semantics intact
  const ownerLib = await skillLibrary(d1, "owner", ws.id, { email: "owner@example.org", emailVerified: true })
  const sheet = { "design-sheet.html": "<title>Sheet</title>" }
  const initialBody = "---\nname: checkout\ndescription: Check orders\n---\nOne"
  const { itemId } = await ownerLib.run({
    action: "publish",
    name: "checkout",
    body: initialBody,
    files: { "references/a.md": "A", ...sheet },
  })
  // Share with guest as publish + create a read-only shared skill for permission testing
  await ownerLib.run({ action: "share", itemId, email: "guest@example.org", role: "publish" })
  const guestLib = await skillLibrary(d1, "guest", guestWs.id, { email: "guest@example.org", emailVerified: true })
  const inv = (await guestLib.list()).invitations[0]!
  const { itemId: guestItemId } = await guestLib.run({ action: "accept", invitationId: inv.id, version: 1 })

  const { itemId: roSharedId } = await ownerLib.run({
    action: "publish",
    name: "readonly-shared",
    body: "---\nname: readonly-shared\ndescription: Read only\n---\nBody",
    files: { "references/r.md": "R" },
  })
  await ownerLib.run({ action: "share", itemId: roSharedId, email: "guest@example.org", role: "read" })
  const roInv = (await guestLib.list()).invitations[0]!
  const { itemId: guestRoItemId } = await guestLib.run({ action: "accept", invitationId: roInv.id, version: 1 })

  // 4a. update_skill with files (with caller email): 2 D1 RTTs, 1 items SELECT, preserves design-sheet.html
  const updateArgs = {
    id: ws.id,
    itemId,
    version: 1,
    name: "checkout",
    body: "---\nname: checkout\ndescription: Check orders\n---\nTwo",
    files: { "references/a.md": "B", "references/b.md": "New" },
    agent: { harness: "Codex" },
  }
  const publisher = defineHandler(agentMcp(d1, { user: { id: "owner" }, scopes: [], clientId: "test", clientName: "test" }))
  const before = await ownerLib.show(itemId)
  const events = await d1.select().from(history)
  for (const [id, origin, version, status] of [
    [1, "https://other.test", "2025-11-25", 403],
    [null, "https://example.test", "2025-11-25", 400],
    [1, "https://example.test", "unsupported", 400],
  ] as const) {
    const response = await publisher.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", origin, "mcp-protocol-version": version },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "update_skill", arguments: updateArgs } }),
    }))
    assert.equal(response.status, status)
    assert.deepEqual(await ownerLib.show(itemId), before)
    assert.deepEqual(await d1.select().from(history), events)
  }

  reset()
  const updOk = await ownerCall("update_skill", updateArgs)
  assert.equal(updOk.isError, false, updOk.text)
  assert.deepEqual(JSON.parse(updOk.text), { id: itemId, name: "checkout", version: 2 })
  assert.equal(rpcs(), 2, "update_skill with files must take 2 D1 RTTs")
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)
  assert.deepEqual((await ownerLib.show(itemId)).release.files, { "references/a.md": "B", "references/b.md": "New", ...sheet })
  const acts = await d1.select().from(skillActivity).where(eq(skillActivity.itemId, itemId))
  assert.equal(acts.length, 2)
  assert.equal(acts[1]?.event.action, "skill.updated")

  // 4b. update_skill with files (without caller email in token): STILL 2 D1 RTTs!
  reset()
  const updNoEmail = await ownerNoEmailCall("update_skill", {
    id: ws.id,
    itemId,
    version: 2,
    name: "checkout",
    body: "---\nname: checkout\ndescription: Check orders\n---\nThree",
    files: { "references/a.md": "C" },
  })
  assert.equal(updNoEmail.isError, false, updNoEmail.text)
  assert.equal(JSON.parse(updNoEmail.text).version, 3)
  assert.equal(rpcs(), 2, "update_skill without preloaded user email must still take 2 D1 RTTs")

  // 4c. update_skill error cases: stale version 409, rename 409, miscased sheet 400, shared skill 403, read-only 403, stranger 404, no-publish Unknown tool
  const staleUpd = await ownerCall("update_skill", { id: ws.id, itemId, version: 1, name: "checkout", body: initialBody, files: {} })
  assert.equal(staleUpd.isError, true)
  assert.match(staleUpd.text, /Read the latest version/)
  const renameUpd = await ownerCall("update_skill", { id: ws.id, itemId, version: 3, name: "renamed", body: "---\nname: renamed\ndescription: x\n---\nBody", files: {} })
  assert.equal(renameUpd.isError, true)
  assert.match(renameUpd.text, /different name/)
  const miscasedUpd = await ownerCall("update_skill", { id: ws.id, itemId, version: 3, name: "checkout", body: initialBody, files: { "Design-Sheet.html": "x" } })
  assert.equal(miscasedUpd.isError, true)
  assert.match(miscasedUpd.text, /in lowercase, not Design-Sheet\.html/)
  const sharedUpd = await guestCall("update_skill", { id: guestWs.id, itemId: guestItemId, version: 1, name: "checkout", body: initialBody, files: {} })
  assert.equal(sharedUpd.isError, true)
  assert.match(sharedUpd.text, /propose_skill/)
  const roUpd = await ownerCall("update_skill", { id: readOnlyWs.id, itemId, version: 3, name: "checkout", body: initialBody, files: {} })
  assert.equal(roUpd.isError, true)
  assert.match(roUpd.text, /Read and publish/)
  const strangerUpd = await ownerCall("update_skill", { id: guestWs.id, itemId: guestItemId, version: 1, name: "checkout", body: initialBody, files: {} })
  assert.equal(strangerUpd.isError, true)
  assert.match(strangerUpd.text, /No profile/)
  const unauthUpd = await readerCall("update_skill", { id: readerWs.id, itemId, version: 3, name: "checkout", body: initialBody, files: {} })
  assert.match(unauthUpd.protocolError ?? "", /Unknown tool/)

  // 4d. propose_skill on personal skill: 2 D1 RTTs, 1 items SELECT, preserves design-sheet.html
  reset()
  const propPersonal = await ownerCall("propose_skill", {
    id: ws.id,
    itemId,
    version: 3,
    name: "checkout",
    body: "---\nname: checkout\ndescription: Check orders\n---\nProposal 1",
    files: { "references/a.md": "P1" },
  })
  assert.equal(propPersonal.isError, false, propPersonal.text)
  assert.deepEqual(JSON.parse(propPersonal.text), { ok: true, itemId })
  assert.equal(rpcs(), 2, "propose_skill (personal) must take 2 D1 RTTs")
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)

  // 4e. propose_skill on shared skill (with publish grant): 2 D1 RTTs, 1 items SELECT, preserves upstream design-sheet.html!
  reset()
  const propShared = await guestCall("propose_skill", {
    id: guestWs.id,
    itemId: guestItemId,
    version: 3,
    name: "checkout",
    body: "---\nname: checkout\ndescription: Check orders\n---\nGuest proposal",
    files: { "references/a.md": "G1" },
    agent: { harness: "Codex" },
  })
  assert.equal(propShared.isError, false, propShared.text)
  assert.deepEqual(JSON.parse(propShared.text), { ok: true, itemId: guestItemId })
  assert.equal(rpcs(), 2, "propose_skill (shared) must take 2 D1 RTTs")
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)
  const savedProposals = (await ownerLib.show(itemId)).proposals
  assert.equal(savedProposals.length, 2)
  assert.deepEqual(savedProposals.find(p => p.author === "guest@example.org")?.files, { "references/a.md": "G1", ...sheet })

  // 4f. propose_skill without caller email: STILL 2 D1 RTTs!
  reset()
  const propNoEmail = await ownerNoEmailCall("propose_skill", {
    id: ws.id,
    itemId,
    version: 3,
    name: "checkout",
    body: "---\nname: checkout\ndescription: Check orders\n---\nProposal 2",
    files: { "references/a.md": "P2" },
  })
  assert.equal(propNoEmail.isError, false, propNoEmail.text)
  assert.equal(rpcs(), 2, "propose_skill without preloaded email must still take 2 D1 RTTs")

  // 4g. propose_skill error cases: read-only grant 403, stale version 409, miscased sheet 400, read-only workspace 403, stranger 404, no-publish Unknown tool
  const proposalsBeforeErr = (await d1.select().from(skillProposals)).length
  const roGrantProp = await guestCall("propose_skill", {
    id: guestWs.id, itemId: guestRoItemId, version: 1, name: "readonly-shared",
    body: "---\nname: readonly-shared\ndescription: Read only\n---\nEdited", files: {},
  })
  assert.equal(roGrantProp.isError, true)
  assert.match(roGrantProp.text, /permission/)
  const staleProp = await ownerCall("propose_skill", {
    id: ws.id, itemId, version: 1, name: "checkout", body: initialBody, files: {},
  })
  assert.equal(staleProp.isError, true)
  assert.match(staleProp.text, /Read the latest version/)
  const miscasedProp = await ownerCall("propose_skill", {
    id: ws.id, itemId, version: 3, name: "checkout", body: initialBody, files: { "Design-Sheet.html": "x" },
  })
  assert.equal(miscasedProp.isError, true)
  assert.match(miscasedProp.text, /in lowercase/)
  const roSpaceProp = await ownerCall("propose_skill", {
    id: readOnlyWs.id, itemId, version: 3, name: "checkout", body: initialBody, files: {},
  })
  assert.equal(roSpaceProp.isError, true)
  assert.match(roSpaceProp.text, /Read and publish/)
  const strangerProp = await ownerCall("propose_skill", {
    id: guestWs.id, itemId: guestItemId, version: 3, name: "checkout", body: initialBody, files: {},
  })
  assert.equal(strangerProp.isError, true)
  assert.match(strangerProp.text, /No profile/)
  const unauthProp = await readerCall("propose_skill", {
    id: readerWs.id, itemId, version: 3, name: "checkout", body: initialBody, files: {},
  })
  assert.match(unauthProp.protocolError ?? "", /Unknown tool/)
  assert.equal((await d1.select().from(skillProposals)).length, proposalsBeforeErr)

  // Verify workspace still intact
  assert.ok((await getWorkspace(d1, "owner", ws.id)).items.some(i => i.id === itemId && i.version === 3))
})
