import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { defineHandler } from "h3"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import { drizzle } from "drizzle-orm/node-sqlite"
import * as v from "valibot"
import { doctorReport } from "../shared/doctor.ts"
import { readPreference, readPreferenceName } from "../shared/read-preference.ts"
import { user } from "../server/databases/default/auth.ts"
import {
  batchQueries, bindDevice, createWorkspace, deviceSyncFromToken,
  getDoctorWorkspace, getItem, getWorkspace, getWorkspaceSummary, getWorkspaceWithInventory, listConnections,
  machineFromToken, requestDoctor, restrictToSkills, saveItem, setPrimary, setSkillTarget, setTargetDefault, teleproxyServer, type Db,
} from "../server/utils/everyplace.ts"
import { claudeFallback } from "../server/utils/claude-fallback.ts"
import { saveActions, workspaceActions } from "../server/utils/actions.ts"
import { saveJobs, workspaceJobs } from "../server/utils/jobs.ts"
import { saveUsage, setAgentUsageAccess, usagePage, workspaceUsage } from "../server/utils/usage.ts"
import { saveWorkflows, workspaceWorkflows } from "../server/utils/workflows.ts"
import { clearLimitations, contributeLimitations, fleetLimitations, reportLimitation, workspaceLimitations } from "../server/utils/limitations.ts"
import { deviceQuota, readTeleproxy, readTeleproxyWithReader } from "../server/utils/teleproxy.ts"
import { actionsAccess } from "../server/utils/teleproxy-actions.ts"
import { manageReader, teleproxySummaryResponse } from "../server/utils/teleproxy-reader.ts"
import { HistoryQuery, workspaceHistoryPage } from "../server/utils/history.ts"
import { claimDeliveries, createWebhook, listWebhooks } from "../server/utils/webhooks.ts"
import { createTask, listTasks } from "../server/utils/tasks.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp } from "../server/utils/agent-mcp.ts"
import { operationUser } from "../server/utils/operation-user.ts"
import { acceptConsoleLink, requestConsoleLink } from "../server/utils/console-link.ts"
import { createOrganization, organizationDirectory, organizationRequest, workspaceIndex } from "../server/utils/organizations.ts"
import { skillLibrary, skillTokenRequest } from "../server/utils/skill-library.ts"
import { readRelease, releaseResponse, skillToken } from "../server/utils/skill-access.ts"
import { serveCatalog } from "../server/utils/skill-catalog.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import { pairComputer, testAuth, testDb, testKeys } from "./helpers.ts"

function trackedDb() {
  const queries: string[] = []
  const db = testDb({ logQuery(q) { queries.push(q) } })
  return {
    db,
    queries,
    reset() { queries.length = 0 },
  }
}

test("new D1 indexes eliminate full table scans on hot server queries", () => {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  for (const dir of dirs) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))

  const cases: [string, string, (string | number)[]][] = [
    ["skill_grants_email_member_idx", "SELECT * FROM skill_grants WHERE email = ? AND member_id IS NULL", ["a@example.org"]],
    ["skill_grants_member_idx", "SELECT * FROM skill_grants WHERE member_id = ?", ["mb_1"]],
    ["skill_proposals_item_idx", "SELECT * FROM skill_proposals WHERE item_id = ?", ["it_1"]],
    ["skill_proposals_grant_idx", "SELECT * FROM skill_proposals WHERE grant_id = ?", ["gr_1"]],
    ["skill_exclusions_item_idx", "SELECT * FROM skill_exclusions WHERE item_id = ?", ["it_1"]],
    ["workspaces_primary_machine_idx", "SELECT id FROM workspaces WHERE primary_machine_id = ?", ["mc_1"]],
    ["direct_limitations_contributed_at_idx", "SELECT * FROM direct_limitations WHERE contributed = 1 AND at BETWEEN ? AND ?", [100, 200]],
    ["computer_actions_machine_at_idx",
      "SELECT * FROM computer_actions JOIN machines ON machines.id = computer_actions.machine_id WHERE machines.workspace_id = ? AND computer_actions.at >= ? ORDER BY computer_actions.at DESC",
      ["ws_1", 1000]],
    ["computer_actions_machine_at_idx", "SELECT rowid FROM computer_actions WHERE machine_id = ? AND at < ? LIMIT 100", ["mc_1", 1000]],
    ["teleproxy_actions_machine_idx", "SELECT * FROM teleproxy_actions WHERE machine_id = ?", ["mc_1"]],
  ]
  for (const [indexName, sql, params] of cases) {
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map(r => r.detail).join(" | ")
    assert.ok(plan.includes(indexName), `Expected ${indexName} in plan: ${plan}`)
    assert.ok(!plan.includes("SCAN "), `Unexpected table SCAN in plan: ${plan}`)
  }
})

test("device polling routes minimize queries and drop unused blobs", async () => {
  const { db, queries, reset } = trackedDb()
  const ws = await createWorkspace(db, "owner", "Personal")
  const { token, machineId } = await pairComputer(db, "owner", ws.id, "Laptop")
  const auth = `Bearer ${token}`
  await setPrimary(db, "owner", ws.id, machineId, null)
  const now = Date.parse("2026-12-15T12:00:00Z")

  // machineFromToken omits large blobs like icon, agentFiles, setup, modelReport
  const machine = await machineFromToken(db, testKeys(db), auth)
  assert.equal("icon" in machine, false)
  assert.equal("agentFiles" in machine, false)
  assert.equal("setup" in machine, false)
  assert.equal("modelReport" in machine, false)

  // deviceSyncFromToken unchanged poll: 1 token+workspace join + 1 UPDATE (no model_rules fetched)
  reset()
  const syncResult = await deviceSyncFromToken(db, testKeys(db), auth, { applied: 0, since: 0 })
  assert.deepEqual(syncResult, { revision: 0, items: null })
  assert.equal(queries.length, 2)
  assert.equal(queries[0]!.includes("model_rules"), false)

  // Doctor completion folds into the main UPDATE (still 2 queries total) and respects CAS guard
  const firstRun = await requestDoctor(db, "owner", ws.id)
  reset()
  const completed = await deviceSyncFromToken(db, testKeys(db), auth, { applied: 0, since: 0, doctor: { id: firstRun.id, changed: 2 } })
  assert.deepEqual(completed, { revision: 0, items: null })
  assert.equal(queries.length, 2)
  assert.equal((await machineFromToken(db, testKeys(db), auth)).doctor?.result?.changed, 2)

  // teleproxyServer: 1 INNER JOIN query
  reset()
  assert.deepEqual(await teleproxyServer(db, testKeys(db), auth, "owner"), { machineId })
  assert.equal(queries.length, 1)

  // readTeleproxy: 1 LEFT JOIN query
  await deviceQuota(db, machineId, {
    action: "report", snapshot: "snap-1",
    accounts: [{ id: "acc-1", provider: "codex", state: "ready", eligible: true, credits: true, checkedAt: now, activity: [] }],
  })
  reset()
  const report = await readTeleproxy(db, "owner", ws.id, "owner")
  assert.equal(report?.snapshot, "snap-1")
  assert.equal(queries.length, 1)
})

test("batchQueries dispatches one db.batch call on D1-compatible databases", async () => {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  for (const dir of dirs) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))
  const baseDb = drizzle({ client: sqlite }) as unknown as Db
  let batchCalls = 0
  let lastBatchLen = 0
  const d1Like = Object.create(baseDb, {
    batch: {
      async value(items: unknown[]) {
        batchCalls++
        lastBatchLen = items.length
        const out = []
        for (const item of items) out.push(await item)
        return out
      },
    },
  }) as Db

  const ws = await createWorkspace(d1Like, "owner", "Personal")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1Like, "owner", ws.id, true)
  const { machineId } = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  const now = Date.parse("2026-12-15T12:00:00Z")

  batchCalls = 0
  await saveUsage(d1Like, machineId, { day: "2026-12-15", updatedAt: now, rows: [] }, now)
  assert.equal(batchCalls, 1)
  assert.equal(lastBatchLen, 2)

  batchCalls = 0
  await saveWorkflows(d1Like, machineId, { day: "2026-12-15", updatedAt: now, workflows: { version: 1, rows: [] } }, now)
  assert.equal(batchCalls, 1)
  assert.equal(lastBatchLen, 2)

  batchCalls = 0
  await reportLimitation(d1Like, "owner", ws.id, {
    feedback_type: "issue", tool_name: "drop.publish", summary: "Timeout", task_completed: false,
  }, now)
  assert.equal(batchCalls, 1)
  assert.equal(lastBatchLen, 2)

  assert.deepEqual(await batchQueries(d1Like, []), [])
})

test("narrow workspace helpers match full getWorkspace output and cut redundant MCP queries", async () => {
  const { db, queries, reset } = trackedDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Personal")
  await setAgentAccess(db, "owner", ws.id, "publish")
  await setAgentUsageAccess(db, "owner", ws.id, true)
  const { machineId } = await pairComputer(db, "owner", ws.id, "Laptop")

  const skill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "notes", body: "---\nname: notes\ndescription: Take notes\n---\nBody" })
  await saveItem(db, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  const inst = await saveItem(db, "owner", ws.id, { kind: "instruction", name: "style.md", body: "Be concise." })
  await setSkillTarget(db, "owner", ws.id, machineId, { itemId: skill.id, agent: "codex", enabled: false }).catch(() => {})

  // getItem: 1 query
  reset()
  assert.deepEqual(await getItem(db, "owner", ws.id, skill.id), skill)
  assert.equal(queries.length, 1)
  assert.equal(await getItem(db, "owner", ws.id, "it_missing"), null)
  await assert.rejects(getItem(db, "stranger", ws.id, skill.id), { status: 404 })

  // listConnections: 1 query
  reset()
  assert.deepEqual(await listConnections(db, "owner", ws.id), [{ name: "Docs", body: "https://docs.example.org/mcp" }])
  assert.equal(queries.length, 1)
  await assert.rejects(listConnections(db, "stranger", ws.id), { status: 404 })

  // getWorkspaceSummary matches getWorkspace without item bodies
  const full = await getWorkspace(db, "owner", ws.id)
  const summary = await getWorkspaceSummary(db, "owner", ws.id)
  assert.deepEqual(summary, {
    ...full,
    items: full.items.map(({ id, name, kind, version, updatedAt }) => ({ id, name, kind, version, updatedAt })),
  })

  // getDoctorWorkspace produces the exact same doctorReport as getWorkspace
  assert.deepEqual(doctorReport(await getDoctorWorkspace(db, "owner", ws.id)), doctorReport(full))
  assert.ok(inst.id)

  // agentMcp get_usage reuses loaded workspaces: 1 workspaces query + 1 usage snapshot query = 2 total
  const handler = defineHandler(agentMcp(db, { user: { id: "owner" }, scopes: [], clientId: "test", clientName: "test" }))
  reset()
  const res = await handler.fetch(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_usage", arguments: {} } }),
  }))
  assert.equal(res.status, 200)
  assert.equal(queries.length, 2)
})

test("operationUser uses index-only queries with zero SCAN user in EXPLAIN QUERY PLAN and 1 batch RPC", async () => {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  for (const dir of dirs) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))

  const logged: { sql: string; params: unknown[] }[] = []
  const baseDb = drizzle({
    client: sqlite,
    logger: { logQuery(sql, params) { logged.push({ sql, params }) } },
  }) as unknown as Db
  let batchCalls = 0
  let lastBatchLen = 0
  const d1Like = Object.create(baseDb, {
    batch: {
      async value(items: unknown[]) {
        batchCalls++
        lastBatchLen = items.length
        const out = []
        for (const item of items) out.push(await item)
        return out
      },
    },
  }) as Db

  await d1Like.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "alice", name: "Alice", email: "alice@example.org", emailVerified: true },
  ])
  await requestConsoleLink(d1Like, "owner", "console@example.org")
  const linkedCtx = {
    user: { id: "console-id", email: "console@example.org", emailVerified: true },
    surface: "mcp" as const,
    access: { mode: "token" as const, via: "console" as const, sections: "all" as const },
  }
  await acceptConsoleLink(d1Like, linkedCtx, "owner@example.org")

  logged.length = 0
  batchCalls = 0
  assert.equal((await operationUser(d1Like, linkedCtx)).id, "owner")
  assert.equal(batchCalls, 1)
  assert.equal(lastBatchLen, 2)
  assert.equal(logged.length, 2)
  for (const { sql, params } of logged) {
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params as (string | number)[]) as { detail: string }[])
      .map(r => r.detail).join(" | ")
    assert.ok(!plan.includes("SCAN "), `Unexpected table SCAN in operationUser plan: ${plan} (${sql})`)
    assert.ok(plan.includes("SEARCH "), `Expected index SEARCH in operationUser plan: ${plan} (${sql})`)
  }
})

test("D1 batchQueries consolidation, folded workspace/teleproxy reads, org install, and MCP write query counts", async () => {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  for (const dir of dirs) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))

  const queries: string[] = []
  const baseDb = drizzle({ client: sqlite, logger: { logQuery(q) { queries.push(q) } } }) as unknown as Db
  let batchCalls = 0
  let batchQueriesCount = 0
  const d1Like = Object.create(baseDb, {
    batch: {
      async value(items: unknown[]) {
        batchCalls++
        batchQueriesCount += items.length
        const out = []
        for (const item of items) out.push(await item)
        return out
      },
    },
  }) as Db
  const resetCounts = () => { queries.length = 0; batchCalls = 0; batchQueriesCount = 0 }
  const rpcs = () => queries.length - batchQueriesCount + batchCalls

  await d1Like.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(d1Like, "owner", "Personal")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1Like, "owner", ws.id, true)
  const { machineId } = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  await setPrimary(d1Like, "owner", ws.id, machineId, null)
  await saveInventory(d1Like, "owner", ws.id, { profile: "Personal", version: 0, apps: [] })
  const now = Date.parse("2026-12-15T12:00:00Z")
  await saveJobs(d1Like, machineId, { epoch: true }, now)
  await saveJobs(d1Like, machineId, { epoch: 0, report: { reportedAt: now, jobs: [] } }, now)
  await saveActions(d1Like, machineId, { epoch: true }, now)
  await saveActions(d1Like, machineId, { epoch: 0, actions: [{ id: "00000000-0000-4000-8000-000000000001", at: now, kind: "revive", actor: "recovery", subjectKind: "thread", subject: "0".repeat(64), outcome: "ok" }] }, now)
  await deviceQuota(d1Like, machineId, {
    action: "report", snapshot: "snap-1",
    accounts: [{ id: "acc-1", provider: "codex", state: "ready", eligible: true, credits: true, checkedAt: now, activity: [] }],
  })
  await manageReader(d1Like, "owner", ws.id, "owner", "create")

  // getWorkspaceWithInventory: 1 D1 RPC (1 batch of workspace+inventory, items, machines, exclusions)
  resetCounts()
  const fullWithInv = await getWorkspaceWithInventory(d1Like, "owner", ws.id)
  assert.equal(fullWithInv.inventory.version, 1)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  await assert.rejects(getWorkspaceWithInventory(d1Like, "stranger", ws.id), { status: 404 })

  // readTeleproxyWithReader: 1 single query
  resetCounts()
  const tp = await readTeleproxyWithReader(d1Like, "owner", ws.id, "owner")
  assert.equal(tp.report?.snapshot, "snap-1")
  assert.equal(tp.hasReader, true)
  assert.equal(rpcs(), 1)
  await assert.rejects(readTeleproxyWithReader(d1Like, "stranger", ws.id, "owner"), { status: 404 })

  // workspaceJobs, workspaceUsage, workspaceLimitations, getWorkspaceSummary, getDoctorWorkspace: 1 batch RPC each + 404 for stranger
  for (const [name, fn, strangerFn] of [
    ["workspaceJobs", () => workspaceJobs(d1Like, "owner", ws.id, now), () => workspaceJobs(d1Like, "stranger", ws.id, now)],
    ["workspaceActions", () => workspaceActions(d1Like, "owner", ws.id, {}, now), () => workspaceActions(d1Like, "stranger", ws.id, {}, now)],
    ["workspaceUsage", () => workspaceUsage(d1Like, "owner", ws.id, now), () => workspaceUsage(d1Like, "stranger", ws.id, now)],
    ["workspaceLimitations", () => workspaceLimitations(d1Like, "owner", { id: ws.id, days: 7, includeDetails: false }, now), () => workspaceLimitations(d1Like, "stranger", { id: ws.id, days: 7, includeDetails: false }, now)],
    ["getWorkspaceSummary", () => getWorkspaceSummary(d1Like, "owner", ws.id), () => getWorkspaceSummary(d1Like, "stranger", ws.id)],
    ["getDoctorWorkspace", () => getDoctorWorkspace(d1Like, "owner", ws.id), () => getDoctorWorkspace(d1Like, "stranger", ws.id)],
  ] as const) {
    resetCounts()
    await fn()
    assert.equal(batchCalls, 1, `${name} should use 1 batchQueries call`)
    assert.equal(rpcs(), 1, `${name} should take 1 D1 RPC`)
    await assert.rejects(strangerFn(), { status: 404 }, `${name} must 404 on stranger`)
  }

  // skillLibrary list & show: 1 batch RPC each
  const library = await skillLibrary(d1Like, "owner", ws.id, { email: "owner@example.org", emailVerified: true })
  const { itemId } = await library.run({ action: "publish", name: "notes", body: "---\nname: notes\ndescription: First\n---\nHi", files: { "a.md": "A" } })
  resetCounts()
  await library.list()
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  resetCounts()
  await library.show(itemId)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 2) // 1 resolve + 1 batch of show queries

  // readRelease skips SELECT * on items (does not read body/files before skill_releases)
  const keys = testAuth(d1Like).api
  const { token: st } = await skillTokenRequest(d1Like, keys, "owner", ws.id, { action: "token", itemId })
  const parsedToken = await skillToken(d1Like, keys, `Bearer ${st}`)
  resetCounts()
  const rel = await readRelease(d1Like, parsedToken, itemId, 1)
  assert.equal(rel.name, "notes")
  assert.equal(queries.length, 2)
  assert.equal(queries[0]!.includes('"body"'), false)
  assert.equal(queries[0]!.includes('"files"'), false)

  // organizationDirectory, organization list/members, and installOrganizationSkill (3 RTTs on happy path)
  const auth = testAuth(d1Like).as("owner")
  await createOrganization(auth.api, "owner", "acme")
  await organizationRequest(d1Like, auth, "owner", ws.id, {
    action: "skills", slug: "acme",
    input: { action: "publish", name: "team-skill", body: "---\nname: team-skill\ndescription: Team\n---\nHi", files: {} },
  }, { email: "owner@example.org", emailVerified: true })
  resetCounts()
  await organizationDirectory(d1Like, "owner", "owner@example.org")
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  resetCounts()
  await organizationRequest(d1Like, auth, "owner", ws.id, { action: "list" }, { email: "owner@example.org", emailVerified: true })
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  resetCounts()
  await organizationRequest(d1Like, auth, "owner", ws.id, { action: "members", slug: "acme" }, { email: "owner@example.org", emailVerified: true })
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 2) // 1 membership lookup + 1 batch of 3
  resetCounts()
  const installed = await organizationRequest(d1Like, auth, "owner", ws.id, { action: "install", slug: "acme", name: "team-skill" }, { email: "owner@example.org", emailVerified: true })
  assert.equal((installed as { ok: boolean }).ok, true)
  assert.equal(queries.length, 4) // 1 membership lookup + 3 install queries (original+release, insert grant returning, insert item returning)

  // Hosted MCP create_skill and set_computer_icon reuse loaded workspaces + caller.user (2 queries total each!)
  const handler = defineHandler(agentMcp(d1Like, {
    user: { id: "owner", email: "owner@example.org", emailVerified: true },
    scopes: [], clientId: "test", clientName: "test",
  }))
  const mcpCall = (name: string, args: Record<string, unknown>) => handler.fetch(new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }))

  resetCounts()
  const iconRes = await mcpCall("set_computer_icon", { id: ws.id, machineId, icon: "server" })
  assert.equal(iconRes.status, 200)
  const iconBody = await iconRes.json() as { result: { isError?: boolean } }
  assert.notEqual(iconBody.result.isError, true)
  // History adds a lookup for the row to merge into, and its row and quota count go in the write's batch.
  assert.equal(queries.length, 5)

  resetCounts()
  const createRes = await mcpCall("create_skill", {
    id: ws.id, name: "fast-skill", body: "---\nname: fast-skill\ndescription: Fast\n---\nBody", files: { "ref.md": "Ref" },
  })
  assert.equal(createRes.status, 200)
  const createBody = await createRes.json() as { result: { isError?: boolean } }
  assert.notEqual(createBody.result.isError, true)
  assert.equal(queries.length, 4) // plus the history row and quota count, in the same batch

  resetCounts()
  const createBodyOnlyRes = await mcpCall("create_skill", {
    id: ws.id, name: "body-only-skill", body: "---\nname: body-only-skill\ndescription: Body only\n---\nBody",
  })
  assert.equal(createBodyOnlyRes.status, 200)
  const createBodyOnly = await createBodyOnlyRes.json() as { result: { isError?: boolean } }
  assert.notEqual(createBodyOnly.result.isError, true)
  assert.equal(queries.length, 4) // plus the history row and quota count, in the same batch

  // Still enforces 404 on stranger workspace & 403 on read-only workspace
  const readOnlyWs = await createWorkspace(d1Like, "owner", "ReadOnly")
  await setAgentAccess(d1Like, "owner", readOnlyWs.id, "read")
  const roBody = await (await mcpCall("set_computer_icon", { id: readOnlyWs.id, machineId, icon: "server" })).json() as { result: { isError: boolean; content: { text: string }[] } }
  assert.equal(roBody.result.isError, true)
  assert.match(roBody.result.content[0]!.text, /Read and publish/)
  const missingBody = await (await mcpCall("set_computer_icon", { id: "ws_missing", machineId, icon: "server" })).json() as { result: { isError: boolean; content: { text: string }[] } }
  assert.equal(missingBody.result.isError, true)
  assert.match(missingBody.result.content[0]!.text, /No profile/)
})

test("ETag / If-None-Match 304 Not Modified with zero staleness on skill catalog, skill releases, and Teleproxy summary", async () => {
  const { db, queries, reset } = trackedDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Work")
  const library = await skillLibrary(db, "owner", ws.id, { email: "owner@example.org", emailVerified: true })
  const folder = { name: "notes", body: "---\nname: notes\ndescription: First\n---\nV1", files: { "a.md": "A" } }
  const { itemId } = await library.run({ action: "publish", ...folder })
  await library.run({ action: "visibility", itemId, version: 1, public: true })

  // 1. Public skill catalog: index.json, archive (.tar.gz), and file route
  const catalogReq = (path: string, ifNoneMatch?: string) =>
    serveCatalog(db, new Request("https://example.test/.well-known/" + path, {
      headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : undefined,
    }))

  const idx1 = (await catalogReq("agent-skills/index.json"))!
  assert.equal(idx1.status, 200)
  assert.equal(idx1.headers.get("cache-control"), "public, no-cache")
  const idxEtag1 = idx1.headers.get("etag")!
  assert.match(idxEtag1, /^"sha256:[0-9a-f]{64}"$/)
  assert.equal((await catalogReq("agent-skills/index.json", idxEtag1))!.status, 304)

  const arch1 = (await catalogReq("agent-skills/notes.tar.gz"))!
  assert.equal(arch1.status, 200)
  const archEtag1 = arch1.headers.get("etag")!
  assert.ok(archEtag1)
  reset()
  const arch304 = (await catalogReq("agent-skills/notes.tar.gz", archEtag1))!
  assert.equal(arch304.status, 304)
  assert.equal(arch304.headers.get("etag"), archEtag1)
  assert.equal(arch304.headers.get("cache-control"), "public, no-cache")
  // Verify archive BLOB was NOT selected on 304 hit!
  assert.equal(queries.length, 1)
  assert.equal(queries[0]!.includes('"archive"'), false)

  const file1 = (await catalogReq("skills/notes/a.md"))!
  assert.equal(file1.status, 200)
  const fileEtag1 = file1.headers.get("etag")!
  assert.equal((await catalogReq("skills/notes/a.md", fileEtag1))!.status, 304)
  assert.equal((await catalogReq("skills/notes/missing.md", fileEtag1))!.status, 404)

  // Publish v2 -> zero staleness: old ETags immediately get 200 with new content & ETag
  await library.run({ action: "publish", itemId, version: 1, ...folder, body: "---\nname: notes\ndescription: Second\n---\nV2", files: {} })
  await library.run({ action: "visibility", itemId, version: 2, public: true })
  const idx2 = (await catalogReq("agent-skills/index.json", idxEtag1))!
  assert.equal(idx2.status, 200)
  assert.notEqual(idx2.headers.get("etag"), idxEtag1)
  const arch2 = (await catalogReq("agent-skills/notes.tar.gz", archEtag1))!
  assert.equal(arch2.status, 200)
  assert.notEqual(arch2.headers.get("etag"), archEtag1)
  assert.equal((await catalogReq("skills/notes/a.md", fileEtag1))!.status, 404)

  // Make skill private -> zero staleness: 404 even with latest ETag
  const latestArchEtag = arch2.headers.get("etag")!
  await library.run({ action: "visibility", itemId, version: 2, public: false })
  assert.equal((await catalogReq("agent-skills/notes.tar.gz", latestArchEtag))!.status, 404)
  assert.equal((await catalogReq("agent-skills/index.json", idx2.headers.get("etag")!))!.status, 200)

  // 2. Skill release GET ETag / 304 (with private, no-store)
  const relHandler = defineHandler(event => releaseResponse(event, "sha256:abc", { itemId, version: 1, digest: "sha256:abc" }))
  const rel200 = await relHandler.fetch(new Request("https://example.test/api/skills/it_1/releases/1"))
  assert.equal(rel200.status, 200)
  assert.equal(rel200.headers.get("etag"), '"sha256:abc"')
  assert.equal(rel200.headers.get("cache-control"), "private, no-store")
  const rel304 = await relHandler.fetch(new Request("https://example.test/api/skills/it_1/releases/1", {
    headers: { "if-none-match": '"sha256:abc"' },
  }))
  assert.equal(rel304.status, 304)
  assert.equal(rel304.headers.get("etag"), '"sha256:abc"')
  assert.equal(rel304.headers.get("cache-control"), "private, no-store")

  // 3. Teleproxy summary ETag / 304 (after auth succeeds!)
  const { machineId } = await pairComputer(db, "owner", ws.id, "Server")
  await setPrimary(db, "owner", ws.id, machineId, null)
  const { token: readerToken } = await manageReader(db, "owner", ws.id, "owner", "create")
  const authHeader = `Bearer ${readerToken}`
  const summaryReq = (auth: string | null, ifNoneMatch?: string) => teleproxySummaryResponse(
    db,
    new Request("https://example.test/api/teleproxy/v1/summary", {
      headers: { ...(auth ? { authorization: auth } : {}), ...(ifNoneMatch ? { "if-none-match": ifNoneMatch } : {}) },
    }),
    "owner",
    () => true,
  )
  const sum1 = await summaryReq(authHeader)
  assert.equal(sum1.status, 200)
  assert.equal(sum1.headers.get("cache-control"), "private, no-store")
  const sumEtag1 = sum1.headers.get("etag")!
  assert.match(sumEtag1, /^W\/"[0-9a-f]{64}"$/)
  const sum304 = await summaryReq(authHeader, sumEtag1)
  assert.equal(sum304.status, 304)
  assert.equal(sum304.headers.get("etag"), sumEtag1)
  assert.equal(sum304.headers.get("cache-control"), "private, no-store")
  // Unauthenticated request with matching ETag STILL gets 401!
  await assert.rejects(summaryReq(null, sumEtag1), { status: 401 })
  await assert.rejects(summaryReq("Bearer epq_wrong", sumEtag1), { status: 401 })
  // After new quota report, old ETag returns 200 with updated ETag
  const now = Date.parse("2026-12-15T12:00:00Z")
  await deviceQuota(db, machineId, {
    action: "report", snapshot: "snap-2",
    accounts: [{ id: "acc-1", provider: "codex", state: "ready", eligible: true, credits: true, checkedAt: now, activity: [] }],
  })
  const sum2 = await summaryReq(authHeader, sumEtag1)
  assert.equal(sum2.status, 200)
  assert.notEqual(sum2.headers.get("etag"), sumEtag1)
  assert.equal((await summaryReq(authHeader, sum2.headers.get("etag")!)).status, 304)
})

test("hot routes eliminate redundant D1 round-trips and N+1 history/task loops", async () => {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON")
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()
  for (const dir of dirs) sqlite.exec(readFileSync(new URL(dir + "/migration.sql", root), "utf8"))

  const queries: { sql: string; params: unknown[] }[] = []
  let batchCalls = 0
  let batchQueriesCount = 0
  // D1 returns objects in batches, but positional rows for standalone raw reads.
  const client = {
    prepare(sql: string) {
      return {
        bind(...params: (string | number | null)[]) {
          queries.push({ sql, params })
          const stmt = sqlite.prepare(sql)
          return {
            async raw() {
              stmt.setReturnArrays(true)
              return stmt.all(...params)
            },
            async all() { return { results: stmt.all(...params) } },
            async run() { return stmt.run(...params) },
          }
        },
      }
    },
    async batch(items: { all(): Promise<unknown> }[]) {
      batchCalls++
      batchQueriesCount += items.length
      return Promise.all(items.map(item => item.all()))
    },
  }
  const d1Like = drizzleD1(client as unknown as Parameters<typeof drizzleD1>[0]) as unknown as Db
  const authDb = drizzle({ client: sqlite }) as unknown as Db
  const resetCounts = () => { queries.length = 0; batchCalls = 0; batchQueriesCount = 0 }
  const rpcs = () => queries.length - batchQueriesCount + batchCalls

  await d1Like.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(d1Like, "owner", "Personal")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1Like, "owner", ws.id, true)
  const primary = await pairComputer(authDb, "owner", ws.id, "Server")
  const laptop = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const keys = testKeys(authDb)
  const laptopAuth = `Bearer ${laptop.token}`
  const rule = { appliesTo: "sdk" as const, remainingPercent: 5 }

  // 1. POST /api/device/sync with claudeFallback: 2 D1 RPCs (down from 3), preserving presence semantics
  resetCounts()
  const syncNoPrimary = await deviceSyncFromToken(d1Like, keys, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.equal("claudeFallback" in syncNoPrimary, false)
  assert.equal(rpcs(), 2)

  await setPrimary(d1Like, "owner", ws.id, primary.machineId, null)
  resetCounts()
  const syncNullRule = await deviceSyncFromToken(d1Like, keys, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.equal(syncNullRule.claudeFallback, null)
  assert.equal(rpcs(), 2)

  await claudeFallback(d1Like, "owner", ws.id, "owner", { machineId: primary.machineId, revision: 0, rule, allowDeviceEdits: false })
  resetCounts()
  const syncWithRule = await deviceSyncFromToken(d1Like, keys, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.deepEqual(syncWithRule.claudeFallback, rule)
  assert.equal(rpcs(), 2)

  // 2. GET /api/workspaces/:id (full, unchanged since, stale since): 1 D1 RPC (down from 2)
  const skill = await saveItem(d1Like, "owner", ws.id, { kind: "skill", name: "notes", body: "---\nname: notes\n---\nBig body" })
  const conn = await saveItem(d1Like, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  await saveInventory(d1Like, "owner", ws.id, {
    profile: "Personal",
    version: 0,
    apps: [{ slug: "docs", name: "Docs", connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  resetCounts()
  const full = await getWorkspaceWithInventory(d1Like, "owner", ws.id)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  assert.equal(full.items?.length, 2)

  resetCounts()
  const unchanged = await getWorkspaceWithInventory(d1Like, "owner", ws.id, String(full.revision))
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  assert.equal(unchanged.items, null)

  resetCounts()
  const stale = await getWorkspaceWithInventory(d1Like, "owner", ws.id, String(full.revision - 1))
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  assert.deepEqual(stale.items, full.items)

  resetCounts()
  const plainWs = await getWorkspace(d1Like, "owner", ws.id)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)
  assert.deepEqual(plainWs.items, full.items)

  const padded = await getWorkspaceWithInventory(d1Like, "owner", ws.id, `0${full.revision}`)
  assert.deepEqual(padded.items, full.items)

  // 3. teleproxy.ts reportHistory N+1 -> 1 batch with quota checks for 5 account changes + 5 hourly windows
  const at = Date.now()
  const clock = (minute: number) => `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`
  const utcMinute = Math.floor((at % 86_400_000) / 60_000)
  const lastWindowStart = utcMinute - (utcMinute % 10)
  const activity = Array.from({ length: 18 }, (_, i) => {
    const start = (lastWindowStart - (17 - i) * 10 + 1440) % 1440
    return { time: `${clock(start)}-${clock(start + 10)}`, success: 3, failed: 1 }
  })
  const fiveAccounts = Array.from({ length: 5 }, (_, i) => ({
    id: `${i}`.repeat(32), name: `Acc ${i}`, provider: "codex" as const, state: "ready" as const,
    eligible: true, credits: true, checkedAt: at, activity,
  }))
  resetCounts()
  await deviceQuota(d1Like, primary.machineId, { action: "report", snapshot: "snap-batch-1", accounts: fiveAccounts })
  // 1 prev SELECT + 1 report UPSERT + 1 history batch (20 statements) = 3 RPCs (down from 2 + 15 = 17)
  assert.equal(rpcs(), 3)
  assert.equal(batchCalls, 1)
  const historyAfterReport = await workspaceHistoryPage(d1Like, "owner", ws.id, v.parse(HistoryQuery, { area: "teleproxy" }))
  assert.equal(historyAfterReport.entries.filter(e => e.type === "teleproxy.account.changed").length, 5)
  assert.equal(historyAfterReport.entries.filter(e => e.type === "teleproxy.hourly").length, 5)
  assert.equal(historyAfterReport.usage.rows >= 10, true)

  // Account-only changes (same hour): 0 usage check + 1 history batch = 3 RPCs total (down from 2 + 5 = 7)
  resetCounts()
  await deviceQuota(d1Like, primary.machineId, {
    action: "report", snapshot: "snap-batch-2",
    accounts: fiveAccounts.map(a => ({ ...a, state: "cooling" as const })),
  })
  assert.equal(rpcs(), 3)
  assert.equal(batchCalls, 1)

  // 4. webhooks.ts claimDeliveries + startDueTasks batching
  const now = Date.parse("2026-12-20T12:00:00Z")
  await createWebhook(d1Like, "owner", {
    id: ws.id, name: "Hook 1", prompt: "Handle", provider: "claude", model: "claude-sonnet", options: {}, project: "/repo",
    filters: [], maxPerHour: 20, maxAgeSeconds: 3600,
  })
  for (let i = 0; i < 3; i++) {
    await createTask(d1Like, "owner", {
      id: ws.id, name: `Task ${i}`, prompt: `Run ${i}`, provider: "claude", model: "claude-sonnet", options: {}, project: "/repo",
      schedule: { kind: "interval", every: 1, unit: "hour" },
    }, now - 7_200_000)
  }
  const machineRef = { id: laptop.machineId, workspaceId: ws.id, skillsOnly: false }
  resetCounts()
  const claimed = await claimDeliveries(d1Like, machineRef, { t3: true, claude: true, codex: true }, now, 2)
  assert.equal(claimed.deliveries.length, 2)
  for (const delivery of claimed.deliveries) {
    const row = sqlite.prepare("SELECT webhook_id FROM webhook_deliveries WHERE id = ? AND state = 'claimed'").get(delivery.id)
    assert.equal(row?.webhook_id, delivery.webhook.id)
    assert.equal(delivery.task, true)
  }
  // 1 cleanup+hooks+quota batch + 1 dueTasks+queuedSelect batch + 2 claim UPDATEs = 4 RPCs (down from 4 + 3 + 1 + 2 = 10)
  assert.equal(batchCalls, 2)
  assert.equal(rpcs(), 4)

  // No runnable hooks short-circuits in 1 RPC (down from 5)
  resetCounts()
  const unrunnable = await claimDeliveries(d1Like, machineRef, { t3: false, claude: false, codex: true }, now, 2)
  assert.equal(unrunnable.deliveries.length, 0)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)

  // 5. Single-RPC batched reads & guards + 404/403 enforcement
  for (const [name, fn, strangerFn] of [
    ["listWebhooks", () => listWebhooks(d1Like, "owner", ws.id), () => listWebhooks(d1Like, "stranger", ws.id)],
    ["listTasks", () => listTasks(d1Like, "owner", ws.id), () => listTasks(d1Like, "stranger", ws.id)],
    ["workspaceHistoryPage", () => workspaceHistoryPage(d1Like, "owner", ws.id, v.parse(HistoryQuery, {})), () => workspaceHistoryPage(d1Like, "stranger", ws.id, v.parse(HistoryQuery, {}))],
    ["fleetLimitations", () => fleetLimitations(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", now), () => fleetLimitations(d1Like, "stranger", ws.id, { days: 7, page: 1 }, "console", now)],
    ["usagePage", () => usagePage(d1Like, "owner", { id: ws.id }, "console", now), () => usagePage(d1Like, "stranger", { id: ws.id }, "console", now)],
    ["workspaceWorkflows", () => workspaceWorkflows(d1Like, "owner", "Personal", { id: ws.id, days: 7 }, now), () => workspaceWorkflows(d1Like, "stranger", "Personal", { id: ws.id, days: 7 }, now)],
    ["actionsAccess", () => actionsAccess(d1Like, "owner", "owner", { id: ws.id }, true), () => actionsAccess(d1Like, "stranger", "owner", { id: ws.id }, true)],
    ["contributeLimitations", () => contributeLimitations(d1Like, "owner", { id: ws.id, tool: "drop.publish", enabled: true }), () => contributeLimitations(d1Like, "stranger", { id: ws.id, tool: "drop.publish", enabled: true })],
    ["clearLimitations", () => clearLimitations(d1Like, "owner", ws.id), () => clearLimitations(d1Like, "stranger", ws.id)],
  ] as const) {
    resetCounts()
    await fn()
    assert.equal(batchCalls, 1, `${name} should use 1 batchQueries call`)
    assert.equal(rpcs(), 1, `${name} should take 1 D1 RPC`)
    await assert.rejects(strangerFn(), { status: 404 }, `${name} must 404 on stranger`)
  }
  await assert.rejects(actionsAccess(d1Like, "owner", "", { id: ws.id }, true), { status: 403 })

  // 6. workspaceIndex (GET /api/workspaces): 1 D1 RPC for returning verified user (down from 2)
  resetCounts()
  const idx = await workspaceIndex(d1Like, "owner", "owner@example.org")
  assert.equal(idx.workspaces.length, 1)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)

  // 7. bindDevice with owned=true (POST /api/device/approve): 1 D1 RPC (down from 3)
  resetCounts()
  await bindDevice(d1Like, "owner", ws.id, "ABCD-EFGH", false, true)
  assert.equal(batchCalls, 1)
  assert.equal(rpcs(), 1)

  // 8. preferenceSelection fetches only kind='connection' columns (no files JSON) in 1 batchQueries
  const prefBody = readPreference([{ status: "direct", name: "Docs" }], "Personal", laptop.machineId)!
  resetCounts()
  await saveItem(d1Like, "owner", ws.id, {
    kind: "instruction",
    name: readPreferenceName,
    body: prefBody,
    profile: "Personal",
    machineId: laptop.machineId,
  })
  const connSelect = queries.find(q => q.sql.includes('from "items"') && q.sql.includes('"items"."kind" = ?') && q.params.includes("connection"))
  assert.ok(connSelect, "preferenceSelection should query only connection items")
  assert.equal(connSelect.sql.includes('"files"'), false)

  // 9. setTargetDefault (2 RPCs, down from 3) and setSkillTarget ownership batching (404 on stranger)
  resetCounts()
  await setTargetDefault(d1Like, "owner", ws.id, { itemIds: [skill.id], agent: "codex", enabled: false })
  assert.equal(rpcs(), 2)
  await assert.rejects(setTargetDefault(d1Like, "stranger", ws.id, { itemIds: [skill.id], agent: "codex", enabled: true }), { status: 404 })
  await assert.rejects(setSkillTarget(d1Like, "stranger", ws.id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: false }), { status: 404 })

  sqlite.prepare("UPDATE machines SET skill_targets = 1 WHERE id = ?").run(laptop.machineId)
  await setSkillTarget(d1Like, "owner", ws.id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: true })
  assert.equal(sqlite.prepare("SELECT enabled FROM skill_exclusions WHERE machine_id = ? AND item_id = ? AND agent = 'codex'").get(laptop.machineId, skill.id)?.enabled, 1)

  // Also verify restrictToSkills primary omits claudeFallback on sync
  await restrictToSkills(d1Like, primary.machineId)
  const syncSkillsOnlyPrimary = await deviceSyncFromToken(d1Like, keys, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.equal("claudeFallback" in syncSkillsOnlyPrimary, false)
})
