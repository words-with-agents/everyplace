import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { defineHandler, HTTPError } from "h3"
import { eq, desc } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import * as v from "valibot"
import { doctorReport } from "../shared/doctor.ts"
import { readPreference, readPreferenceName } from "../shared/read-preference.ts"
import { apikey, user } from "../server/databases/default/auth.ts"
import { everyplaceItems, everyplaceMachines, publicSkills, skillActivity } from "../server/databases/default/everyplace.ts"
import { batchQueries, bindDevice, createWorkspace, deviceSyncFromToken, getDoctorWorkspace, getItem, getWorkspace, getWorkspaceSummary, getWorkspaceWithInventory, listConnections, machineFromToken, removeMachine, requestDoctor, restrictToSkillsFromToken, saveItem, setPrimary, setSkillTarget, setTargetDefault, teleproxyPrimary, teleproxyServer, updateMachine, type Db } from "../server/utils/everyplace.ts"
import { claudeFallback } from "../server/utils/claude-fallback.ts"
import { proxyEndpoint } from "../server/utils/teleproxy-endpoint.ts"
import { saveActionsFromToken, workspaceActions } from "../server/utils/actions.ts"
import { cuaMachinesFromToken, issueBundleTicketFromToken, reportTailscaleFromToken, validateForDevice, verifyBundlePeerFromToken } from "../server/utils/device-inline.ts"
import { saveJobsFromToken, workspaceJobs } from "../server/utils/jobs.ts"
import { saveUsageFromToken, setAgentUsageAccess, usagePage, workspaceUsage, workspaceUsageResponse } from "../server/utils/usage.ts"
import { saveWorkflowsFromToken, workspaceWorkflows } from "../server/utils/workflows.ts"
import { clearLimitations, contributeLimitations, deviceLimitations, fleetLimitations, fleetLimitationsResponse, reportLimitation, saveLimitationsFromToken, workspaceLimitations } from "../server/utils/limitations.ts"
import { deviceQuota, deviceQuotaFromToken, queueReset, readTeleproxy, readTeleproxyWithReader } from "../server/utils/teleproxy.ts"
import { actionsAccess } from "../server/utils/teleproxy-actions.ts"
import { manageReader, teleproxySummaryResponse } from "../server/utils/teleproxy-reader.ts"
import { HistoryQuery, workspaceHistoryPage } from "../server/utils/history.ts"
import { claimDeliveriesFromToken, createWebhook, listWebhooks, receiveWebhook, reportDeliveryFromToken, waitingDeliveries } from "../server/utils/webhooks.ts"
import { createTask, listTasks, listTasksResponse } from "../server/utils/tasks.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp, type BuiltInSkill } from "../server/utils/agent-mcp.ts"
import { operationUser } from "../server/utils/operation-user.ts"
import { acceptConsoleLink, requestConsoleLink } from "../server/utils/console-link.ts"
import type { AgentFiles } from "../server/utils/everyplace-schemas.ts"
import { createOrganization, organizationDirectory, organizationRequest, workspaceIndex } from "../server/utils/organizations.ts"
import { skillLibrary, skillLog, skillTokenRequest } from "../server/utils/skill-library.ts"
import { organizationCliUser, readAgentRelease, readRelease, releaseForToken, releaseResponse, skillToken } from "../server/utils/skill-access.ts"
import { serveCatalog } from "../server/utils/skill-catalog.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import { pairComputer, testAuth, testDb, testKeys, byId } from "./helpers.ts"

function sqliteClient(db: Db) {
  return (db as Db & { $client: DatabaseSync }).$client
}

function trackedBatches(db: Db) {
  const batchSizes: number[] = []
  const d1Like = Object.create(db, {
    batch: {
      async value(items: unknown[]) {
        batchSizes.push(items.length)
        const out = []
        for (const item of items) {
          // D1 returns batch rows keyed by column name, so two columns with one name become one and the rest shift.
          const sql = (item as { toSQL?(): { sql: string } }).toSQL?.().sql
          const names = sql ? sqliteClient(db).prepare(sql).columns().map(column => column.name) : []
          assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], sql)
          out.push(await item)
        }
        return out
      },
    },
  }) as Db
  return { d1Like, batchSizes }
}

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
  const sqlite = sqliteClient(testDb())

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
    ["computer_actions_machine_at_id_idx", "SELECT rowid FROM computer_actions WHERE machine_id = ? AND at < ? LIMIT 100", ["mc_1", 1000]],
    ["teleproxy_actions_machine_idx", "SELECT * FROM teleproxy_actions WHERE machine_id = ?", ["mc_1"]],
    ["items_workspace_revision_idx", "SELECT * FROM items WHERE workspace_id = ? AND revision > ?", ["ws_1", 5]],
    ["items_workspace_revision_idx", "SELECT count(*) FROM items WHERE workspace_id = ?", ["ws_1"]],
    ["items_workspace_targets_idx", "SELECT id, kind, opt_in, target_defaults FROM items WHERE workspace_id = ? ORDER BY kind ASC, name ASC", ["ws_1"]],
    ["history_workspace_machine_idx", "SELECT id FROM history WHERE workspace_id = ? AND machine_id = ? ORDER BY id DESC LIMIT 51", ["ws_1", "mc_1"]],
    ["history_workspace_actor_kind_idx", "SELECT id FROM history WHERE workspace_id = ? AND (CASE WHEN instr(\"actor\", ':') > 0 THEN substr(\"actor\", 1, instr(\"actor\", ':') - 1) ELSE \"actor\" END) = ? ORDER BY id DESC LIMIT 51", ["ws_1", "agent"]],
  ]
  for (const [indexName, sql, params] of cases) {
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map(r => r.detail).join(" | ")
    assert.ok(plan.includes(indexName), `Expected ${indexName} in plan: ${plan}`)
    assert.ok(!plan.includes("SCAN "), `Unexpected table SCAN in plan: ${plan}`)
  }
})

test("a computer's poll reads only the deliveries that wait, not a webhook's whole history", async () => {
  const log: [string, (string | number)[]][] = []
  const db = testDb({ logQuery: (query, params) => log.push([query, params as (string | number)[]]) })
  const workspace = await createWorkspace(db, "owner", "Personal")
  const { token } = await pairComputer(db, "owner", workspace.id, "Laptop")
  const machine = await machineFromToken(db, `Bearer ${token}`)
  log.length = 0
  const now = Date.now()
  await db.select({ waiting: waitingDeliveries(db, machine, now) }).from(user)
  await createWebhook(db, "owner", { id: workspace.id, name: "Hook", prompt: "x", provider: "claude", model: "claude-sonnet", options: {}, project: "/r", filters: [], maxPerHour: 20, maxAgeSeconds: 3600 })
  await claimDeliveriesFromToken(db, byId(machine), { t3: true, claude: true, codex: true }, now)
  const queries = log.filter(([query]) => /^(select|update)/.test(query) && query.includes('"webhook_deliveries"'))
  assert.equal(queries.length, 4)
  for (const [query, params] of queries) {
    const plan = (sqliteClient(db).prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params) as { detail: string }[]).map(row => row.detail).join("; ")
    assert.match(plan, /webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, query)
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
  const machine = await machineFromToken(db, auth)
  assert.equal("icon" in machine, false)
  assert.equal("agentFiles" in machine, false)
  assert.equal("setup" in machine, false)
  assert.equal("modelReport" in machine, false)

  // deviceSyncFromToken unchanged poll: 1 token+workspace join + 1 UPDATE (no model_rules fetched)
  reset()
  const syncResult = await deviceSyncFromToken(db, auth, { applied: 0, since: 0 })
  assert.deepEqual(syncResult, { revision: 0, items: null })
  assert.equal(queries.length, 2)
  assert.equal(queries[0]!.includes("model_rules"), false)

  // Doctor completion folds into the main UPDATE (still 2 queries total) and respects CAS guard
  const firstRun = await requestDoctor(db, "owner", ws.id)
  reset()
  const completed = await deviceSyncFromToken(db, auth, { applied: 0, since: 0, doctor: { id: firstRun.id, changed: 2 } })
  assert.deepEqual(completed, { revision: 0, items: null })
  assert.equal(queries.length, 2)
  assert.equal((await machineFromToken(db, auth)).doctor?.result?.changed, 2)

  // teleproxyServer: 1 INNER JOIN query
  reset()
  assert.deepEqual(await teleproxyServer(db, auth, "owner"), { machineId })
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

test("a skill token lists with its own id in a D1 batch", async () => {
  const { d1Like } = trackedBatches(testDb())
  await d1Like.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(d1Like, "owner", "Personal")
  const { id } = await skillTokenRequest(d1Like, testKeys(d1Like), "owner", ws.id, { action: "token" })
  const { tokens } = await (await skillLibrary(d1Like, "owner", ws.id)).list()
  assert.deepEqual(tokens.map(token => [token.id, token.itemId]), [[id, null]])
})

test("batchQueries dispatches one db.batch call on D1-compatible databases", async () => {
  const { d1Like, batchSizes } = trackedBatches(testDb())

  const ws = await createWorkspace(d1Like, "owner", "Personal")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1Like, "owner", ws.id, true)
  const { machineId } = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  const now = Date.parse("2026-12-15T12:00:00Z")

  batchSizes.length = 0
  await saveUsageFromToken(d1Like, byId(machineId), { day: "2026-12-15", updatedAt: now, rows: [] }, now)
  assert.equal(batchSizes.length, 1)
  assert.equal(batchSizes[0], 3)

  batchSizes.length = 0
  await saveWorkflowsFromToken(d1Like, byId(machineId), { day: "2026-12-15", updatedAt: now, workflows: { version: 1, rows: [] } }, now)
  assert.equal(batchSizes.length, 1)
  assert.equal(batchSizes[0], 3)

  batchSizes.length = 0
  await reportLimitation(d1Like, "owner", ws.id, {
    feedback_type: "issue", tool_name: "drop.publish", summary: "Timeout", task_completed: false,
  }, now)
  assert.equal(batchSizes.length, 1)
  assert.equal(batchSizes[0], 2)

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

  // getWorkspaceSummary matches getWorkspace without item bodies, icons, model reports and agent files
  const full = await getWorkspace(db, "owner", ws.id)
  const summary = await getWorkspaceSummary(db, "owner", ws.id)
  assert.deepEqual(summary, {
    ...full,
    items: full.items.map(({ id, name, kind, version, updatedAt }) => ({ id, name, kind, version, updatedAt })),
    machines: full.machines.map(({ icon: _icon, modelReport: _modelReport, agentFiles: _agentFiles, ...machine }) => machine),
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

test("getWorkspaceSummary never reads or returns icons, model reports and agent files", async () => {
  const { db: sqlite, queries, reset } = trackedDb()
  const { d1Like: db, batchSizes } = trackedBatches(sqlite)
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Personal")
  const skill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "notes", body: "---\nname: notes\ndescription: Take notes\n---\nBody" })
  const ids: string[] = []
  for (const [at, name] of ["Zeta", "Alpha", "Mid"].entries()) {
    const { machineId } = await pairComputer(db, "owner", ws.id, name)
    ids.push(machineId)
    await db.update(everyplaceMachines).set({
      createdAt: at + 1,
      skillTargets: true,
      icon: `data:image/png;base64,${"A".repeat(20_000)}`,
      modelReport: { models: "x".repeat(4_000) } as never,
      agentFiles: [{ agent: "claude", instructions: { text: "y".repeat(20_000) } }] as never,
      doctor: { id: `dc_${at}`, requestedAt: at + 1, result: { completedAt: at + 2, changed: at } },
    }).where(eq(everyplaceMachines.id, machineId))
  }
  await setSkillTarget(db, "owner", ws.id, ids[1]!, { itemId: skill.id, agent: "codex", enabled: false })
  await saveJobsFromToken(db, byId(ids[2]!), { epoch: true })
  await setPrimary(db, "owner", ws.id, ids[0]!, null)

  const full = await getWorkspace(db, "owner", ws.id)
  assert.ok(full.machines.every(machine => machine.icon && machine.modelReport && machine.agentFiles))

  reset()
  batchSizes.length = 0
  const summary = await getWorkspaceSummary(db, "owner", ws.id)
  assert.deepEqual(batchSizes, [4])
  assert.equal(queries.length, 4)
  for (const sql of queries) assert.doesNotMatch(sql, /"(?:icon|agent_files|model_report)"/)

  assert.deepEqual(summary.machines.map(machine => machine.id), ids)
  for (const machine of summary.machines) {
    for (const field of ["icon", "modelReport", "agentFiles"]) assert.equal(field in machine, false, field)
  }
  assert.deepEqual(summary, {
    ...full,
    items: full.items.map(({ id, name, kind, version, updatedAt }) => ({ id, name, kind, version, updatedAt })),
    machines: full.machines.map(({ icon: _icon, modelReport: _modelReport, agentFiles: _agentFiles, ...machine }) => machine),
  })
  await assert.rejects(getWorkspaceSummary(db, "stranger", ws.id), { status: 404 })
})

test("operationUser uses index-only queries with zero SCAN user in EXPLAIN QUERY PLAN and 1 batch RPC", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const { d1Like, batchSizes } = trackedBatches(db)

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
  batchSizes.length = 0
  assert.equal((await operationUser(d1Like, linkedCtx)).id, "owner")
  assert.equal(batchSizes.length, 1)
  assert.equal(batchSizes[0], 2)
  assert.equal(logged.length, 2)
  for (const { sql, params } of logged) {
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params as (string | number)[]) as { detail: string }[])
      .map(r => r.detail).join(" | ")
    assert.ok(!plan.includes("SCAN "), `Unexpected table SCAN in operationUser plan: ${plan} (${sql})`)
    assert.ok(plan.includes("SEARCH "), `Expected index SEARCH in operationUser plan: ${plan} (${sql})`)
  }
})

test("D1 batchQueries consolidation, folded workspace/teleproxy reads, org install, and MCP write query counts", async () => {
  const { db, queries } = trackedDb()
  const { d1Like, batchSizes } = trackedBatches(db)
  const resetCounts = () => { queries.length = 0; batchSizes.length = 0 }
  const rpcs = () => queries.length - batchSizes.reduce((sum, size) => sum + size, 0) + batchSizes.length

  await d1Like.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(d1Like, "owner", "Personal")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1Like, "owner", ws.id, true)
  const { machineId } = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  await setPrimary(d1Like, "owner", ws.id, machineId, null)
  await saveInventory(d1Like, "owner", ws.id, { profile: "Personal", version: 0, apps: [] })
  const now = Date.parse("2026-12-15T12:00:00Z")
  await saveJobsFromToken(d1Like, byId(machineId), { epoch: true }, now)
  await saveJobsFromToken(d1Like, byId(machineId), { epoch: 0, report: { reportedAt: now, jobs: [] } }, now)
  await saveActionsFromToken(d1Like, byId(machineId), { epoch: true }, now)
  await saveActionsFromToken(d1Like, byId(machineId), { epoch: 0, actions: [{ id: "00000000-0000-4000-8000-000000000001", at: now, kind: "revive", actor: "recovery", subjectKind: "thread", subject: "0".repeat(64), outcome: "ok" }] }, now)
  await deviceQuota(d1Like, machineId, {
    action: "report", snapshot: "snap-1",
    accounts: [{ id: "acc-1", provider: "codex", state: "ready", eligible: true, credits: true, checkedAt: now, activity: [] }],
  })
  await manageReader(d1Like, "owner", ws.id, "owner", "create")

  // getWorkspaceWithInventory: 1 D1 RPC (1 batch of workspace+inventory, items, machines, exclusions)
  resetCounts()
  const fullWithInv = await getWorkspaceWithInventory(d1Like, "owner", ws.id)
  assert.equal(fullWithInv.inventory.version, 1)
  assert.equal(batchSizes.length, 1)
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
    assert.equal(batchSizes.length, 1, `${name} should use 1 batchQueries call`)
    assert.equal(rpcs(), 1, `${name} should take 1 D1 RPC`)
    await assert.rejects(strangerFn(), { status: 404 }, `${name} must 404 on stranger`)
  }

  // skillLibrary list & show: 1 batch RPC each
  const library = await skillLibrary(d1Like, "owner", ws.id, { email: "owner@example.org", emailVerified: true })
  const { itemId } = await library.run({ action: "publish", name: "notes", body: "---\nname: notes\ndescription: First\n---\nHi", files: { "a.md": "A" } })
  resetCounts()
  await library.list()
  assert.equal(batchSizes.length, 1)
  assert.equal(rpcs(), 1)
  resetCounts()
  await library.show(itemId)
  assert.equal(batchSizes.length, 1)
  assert.equal(rpcs(), 2) // 1 resolve + 1 batch of show queries

  // readRelease joins items, skill_grants, and skill_releases in 1 query without reading items.body/items.files
  const keys = testAuth(d1Like).api
  const { token: st } = await skillTokenRequest(d1Like, keys, "owner", ws.id, { action: "token", itemId })
  const parsedToken = await skillToken(d1Like, keys, `Bearer ${st}`)
  resetCounts()
  const rel = await readRelease(d1Like, parsedToken, itemId, 1)
  assert.equal(rel.name, "notes")
  assert.equal(queries.length, 1)
  assert.equal(queries[0]!.includes('"items"."body"'), false)
  assert.equal(queries[0]!.includes('"items"."files"'), false)

  // organizationDirectory, organization list/members, and installOrganizationSkill (1 batch after the membership lookup)
  const auth = testAuth(d1Like).as("owner")
  await createOrganization(auth.api, "owner", "acme")
  await organizationRequest(d1Like, auth, "owner", ws.id, {
    action: "skills", slug: "acme",
    input: { action: "publish", name: "team-skill", body: "---\nname: team-skill\ndescription: Team\n---\nHi", files: {} },
  }, { email: "owner@example.org", emailVerified: true })
  resetCounts()
  await organizationDirectory(d1Like, "owner", "owner@example.org")
  assert.equal(batchSizes.length, 1)
  assert.equal(rpcs(), 1)
  resetCounts()
  await organizationRequest(d1Like, auth, "owner", ws.id, { action: "list" }, { email: "owner@example.org", emailVerified: true })
  assert.equal(batchSizes.length, 1)
  assert.equal(rpcs(), 1)
  resetCounts()
  await organizationRequest(d1Like, auth, "owner", ws.id, { action: "members", slug: "acme" }, { email: "owner@example.org", emailVerified: true })
  assert.equal(batchSizes.length, 1)
  assert.equal(rpcs(), 2) // 1 membership lookup + 1 batch of 3
  resetCounts()
  const installed = await organizationRequest(d1Like, auth, "owner", ws.id, { action: "install", slug: "acme", name: "team-skill" }, { email: "owner@example.org", emailVerified: true })
  assert.equal((installed as { ok: boolean }).ok, true)
  assert.equal(queries.length, 4) // 1 membership lookup + 1 batch of 3 install statements (grant, item, what is installed)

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
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const reset = () => { logged.length = 0 }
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
  // Verify 1 query and 0 archive/release bytes transferred on 304 hit!
  assert.equal(logged.length, 1)
  const hitRow = sqlite.prepare(logged[0]!.sql).get(...logged[0]!.params.map(p => typeof p === "string" || typeof p === "number" ? p : null))
  assert.equal(hitRow?.archive, null)
  assert.equal(hitRow?.body, null)

  const file1 = (await catalogReq("skills/notes/a.md"))!
  assert.equal(file1.status, 200)
  const fileEtag1 = file1.headers.get("etag")!
  assert.equal((await catalogReq("skills/notes/a.md", fileEtag1))!.status, 304)
  assert.equal((await catalogReq("skills/notes/missing.md", fileEtag1))!.status, 404)

  // Publish v2 -> zero staleness: old ETags immediately get 200 with new content & ETag in 1 query
  await library.run({ action: "publish", itemId, version: 1, ...folder, body: "---\nname: notes\ndescription: Second\n---\nV2", files: {} })
  await library.run({ action: "visibility", itemId, version: 2, public: true })
  const idx2 = (await catalogReq("agent-skills/index.json", idxEtag1))!
  assert.equal(idx2.status, 200)
  assert.notEqual(idx2.headers.get("etag"), idxEtag1)
  reset()
  const arch2 = (await catalogReq("agent-skills/notes.tar.gz", archEtag1))!
  assert.equal(arch2.status, 200)
  assert.equal(logged.length, 1)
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
  assert.equal(sumEtag1, '"empty"')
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

test("workspaceUsageResponse ETag 304 skips reading rows blobs and usage queries avoid TEMP B-TREE on rows", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const { d1Like, batchSizes } = trackedBatches(db)
  const explain = (query: string, params: unknown[]) =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params as (string | number | null)[]) as { detail: string }[]).map(r => r.detail).join(" | ")
  const now = Date.parse("2026-12-20T12:00:00Z")

  await d1Like.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(d1Like, "owner", "Work")
  const m1 = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  const m2 = await pairComputer(d1Like, "owner", ws.id, "Desktop")
  const sampleRows = [
    { kind: "model" as const, source: "claude" as const, name: "claude-sonnet-4-5", server: "", calls: 10, errors: 0, timed: 0, durationMs: 0, tokens: { input: 100, cacheRead: 50, cacheWrite: 10, output: 20 } },
    { kind: "skill" as const, name: "review", server: "", calls: 3, errors: 1, timed: 3, durationMs: 300 },
    { kind: "mcp" as const, name: "search", server: "github", calls: 4, errors: 0, timed: 4, durationMs: 200 },
  ]
  for (const m of [m1, m2]) {
    for (let d = 0; d < 10; d++) {
      const day = new Date(now - d * 86_400_000).toISOString().slice(0, 10)
      await saveUsageFromToken(d1Like, byId(m.machineId), { day, updatedAt: now - d * 1000, rows: sampleRows }, now)
    }
  }

  // Cold full / snapshots / summaries: 1 D1 batch RPC each, zero TEMP B-TREE on workspaceUsage
  for (const [label, req] of [
    ["full", {}],
    ["snapshots", { format: "snapshots" as const }],
    ["agents", { format: "agents" as const }],
    ["skills", { summary: "skills" as const, days: 30 as const }],
    ["models", { summary: "models" as const }],
    ["plugin", { summary: "plugin" as const, days: 30 as const, kind: "skill" as const, names: ["review"] }],
  ] as const) {
    logged.length = 0
    batchSizes.length = 0
    const res = await workspaceUsageResponse(d1Like, "owner", ws.id, req, null, now)
    assert.equal(res.status, 200, `${label} should return 200`)
    assert.equal(batchSizes.length, 1, `${label} cold read should take 1 D1 batch RPC`)
    if (label === "full" || label === "snapshots" || label === "agents") {
      for (const q of logged) {
        const plan = explain(q.sql, q.params)
        assert.doesNotMatch(plan, /TEMP B-TREE/, `${label} query must not TEMP B-TREE sort rows: ${plan}`)
      }
    }

    // Warm 304: 1 D1 batch RPC, NEVER selects usage_days.rows!
    logged.length = 0
    batchSizes.length = 0
    const hit = await workspaceUsageResponse(d1Like, "owner", ws.id, req, res.etag, now)
    assert.equal(hit.status, 304, `${label} should return 304 on matching ETag`)
    assert.equal(batchSizes.length, 1, `${label} 304 should take 1 D1 batch RPC`)
    for (const q of logged) {
      assert.equal(q.sql.includes('"rows"'), false, `${label} 304 must not read usage_days.rows: ${q.sql}`)
    }
  }

  // usagePage: 1 D1 batch RPC, inner page_keys subquery uses covering PK index without sorting rows blobs
  logged.length = 0
  batchSizes.length = 0
  const pageRes = await usagePage(d1Like, "owner", { id: ws.id, page: 10 }, "console", now)
  assert.ok(pageRes.snapshot)
  assert.equal(batchSizes.length, 1)
  const pageQuery = logged.find(q => q.sql.includes("page_keys"))
  assert.ok(pageQuery, "usagePage should use deferred page_keys PK lookup")
  const pagePlan = explain(pageQuery.sql, pageQuery.params)
  assert.match(pagePlan, /COVERING INDEX/, `page_keys should use covering index: ${pagePlan}`)
})

test("hot routes eliminate redundant D1 round-trips and N+1 history/task loops", async () => {
  const authDb = testDb()
  const sqlite = sqliteClient(authDb)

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
  const resetCounts = () => { queries.length = 0; batchCalls = 0; batchQueriesCount = 0 }
  const rpcs = () => queries.length - batchQueriesCount + batchCalls

  await d1Like.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(d1Like, "owner", "Personal")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentUsageAccess(d1Like, "owner", ws.id, true)
  const primary = await pairComputer(authDb, "owner", ws.id, "Server")
  const laptop = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const laptopAuth = `Bearer ${laptop.token}`
  const rule = { appliesTo: "sdk" as const, remainingPercent: 5 }

  // 1. POST /api/device/sync with claudeFallback: 1 D1 RPC (down from 2), preserving presence semantics
  resetCounts()
  const syncNoPrimary = await deviceSyncFromToken(d1Like, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.equal("claudeFallback" in syncNoPrimary, false)
  assert.equal(rpcs(), 1)

  await setPrimary(d1Like, "owner", ws.id, primary.machineId, null)
  resetCounts()
  const syncNullRule = await deviceSyncFromToken(d1Like, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.equal(syncNullRule.claudeFallback, null)
  assert.equal(rpcs(), 1)

  await claudeFallback(d1Like, "owner", ws.id, "owner", { machineId: primary.machineId, revision: 0, rule, allowDeviceEdits: false })
  resetCounts()
  const syncWithRule = await deviceSyncFromToken(d1Like, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.deepEqual(syncWithRule.claudeFallback, rule)
  assert.equal(rpcs(), 1)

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
  // 1 batch (prev SELECT + report UPSERT) + 1 history batch (20 statements) = 2 RPCs (down from 3)
  assert.equal(rpcs(), 2)
  assert.equal(batchCalls, 2)
  const historyAfterReport = await workspaceHistoryPage(d1Like, "owner", ws.id, v.parse(HistoryQuery, { area: "teleproxy" }))
  assert.equal(historyAfterReport.entries.filter(e => e.type === "teleproxy.account.changed").length, 5)
  assert.equal(historyAfterReport.entries.filter(e => e.type === "teleproxy.hourly").length, 5)
  assert.equal(historyAfterReport.usage.rows >= 10, true)

  // Account-only changes (same hour): 1 batch (prev SELECT + report UPSERT) + 1 history batch = 2 RPCs total
  resetCounts()
  await deviceQuota(d1Like, primary.machineId, {
    action: "report", snapshot: "snap-batch-2",
    accounts: fiveAccounts.map(a => ({ ...a, state: "cooling" as const })),
  })
  assert.equal(rpcs(), 2)
  assert.equal(batchCalls, 2)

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
  const claimed = await claimDeliveriesFromToken(d1Like, byId(machineRef), { t3: true, claude: true, codex: true }, now, 2)
  assert.equal(claimed.deliveries.length, 2)
  for (const delivery of claimed.deliveries) {
    const row = sqlite.prepare("SELECT webhook_id FROM webhook_deliveries WHERE id = ? AND state = 'claimed'").get(delivery.id)
    assert.equal(row?.webhook_id, delivery.webhook.id)
    assert.equal(delivery.task, true)
  }
  // 1 cleanup+hooks+quota batch + 1 dueTasks+queuedSelect batch + 1 atomic claim UPDATE = 3 RPCs (down from 4)
  assert.equal(batchCalls, 2)
  assert.equal(rpcs(), 3)

  // No runnable hooks short-circuits in 1 RPC (down from 5)
  resetCounts()
  const unrunnable = await claimDeliveriesFromToken(d1Like, byId(machineRef), { t3: false, claude: false, codex: true }, now, 2)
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

  // 9. setTargetDefault (1 RPC, down from 3) and setSkillTarget ownership batching (404 on stranger)
  resetCounts()
  await setTargetDefault(d1Like, "owner", ws.id, { itemIds: [skill.id], agent: "codex", enabled: false })
  assert.equal(rpcs(), 1)
  await assert.rejects(setTargetDefault(d1Like, "stranger", ws.id, { itemIds: [skill.id], agent: "codex", enabled: true }), { status: 404 })
  await assert.rejects(setSkillTarget(d1Like, "stranger", ws.id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: false }), { status: 404 })

  sqlite.prepare("UPDATE machines SET skill_targets = 1 WHERE id = ?").run(laptop.machineId)
  await setSkillTarget(d1Like, "owner", ws.id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: true })
  assert.equal(sqlite.prepare("SELECT enabled FROM skill_exclusions WHERE machine_id = ? AND item_id = ? AND agent = 'codex'").get(laptop.machineId, skill.id)?.enabled, 1)

  // Also verify restrictToSkills primary omits claudeFallback on sync
  await restrictToSkillsFromToken(d1Like, byId(primary.machineId))
  const syncSkillsOnlyPrimary = await deviceSyncFromToken(d1Like, laptopAuth, { applied: 0, since: 0, claudeFallback: true })
  assert.equal("claudeFallback" in syncSkillsOnlyPrimary, false)
})

test("workspaceActions uses correlated per-machine top-K index seeks with exact cursor pagination and tie-breaking", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const { d1Like, batchSizes } = trackedBatches(db)
  const explain = (query: string, params: unknown[]) =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params as (string | number | null)[]) as { detail: string }[]).map(r => r.detail).join(" | ")

  const ws = await createWorkspace(d1Like, "owner", "Work")
  const m1 = await pairComputer(d1Like, "owner", ws.id, "M1")
  const m2 = await pairComputer(d1Like, "owner", ws.id, "M2")
  const m3 = await pairComputer(d1Like, "owner", ws.id, "M3")
  const now = Date.parse("2026-12-20T12:00:00Z")
  const hex = (n: number) => String(n).padStart(64, "0")
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

  // Interleave actions across 3 machines including identical timestamps to exercise (at DESC, id DESC) tie-breaking.
  const allExpected: { machineId: string; id: string; at: number; kind: string }[] = []
  const batchByMachine = new Map<string, { id: string; at: number; kind: "revive" | "rotate"; actor: "recovery"; subjectKind: "thread"; subject: string; outcome: "ok" }[]>([
    [m1.machineId, []], [m2.machineId, []], [m3.machineId, []],
  ])
  for (let i = 0; i < 60; i++) {
    const machine = [m1, m2, m3][i % 3]!
    const at = now - Math.floor(i / 6) * 10_000 // 6-way ties across all 3 machines
    const id = uuid(1000 + i)
    const kind = i % 3 === 0 ? "rotate" : "revive"
    batchByMachine.get(machine.machineId)!.push({ id, at, kind, actor: "recovery", subjectKind: "thread", subject: hex(i), outcome: "ok" })
    allExpected.push({ machineId: machine.machineId, id, at, kind })
  }
  for (const [machineId, rows] of batchByMachine) {
    await saveActionsFromToken(d1Like, byId(machineId), { epoch: 0, actions: rows }, now)
  }
  sqlite.exec("ANALYZE")
  allExpected.sort((a, b) => b.at - a.at || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0))

  // Page through all 60 actions 7 at a time and check exact parity + streaming LAST TERM plan on every page
  const collected: string[] = []
  let cursor: string | undefined
  for (let p = 0; p < 20; p++) {
    logged.length = 0
    batchSizes.length = 0
    const res = await workspaceActions(d1Like, "owner", ws.id, { limit: 7, before: cursor }, now)
    assert.equal(batchSizes.length, 1)
    const actionQuery = logged.find(q => q.sql.includes('"computer_actions"'))!
    const plan = explain(actionQuery.sql, actionQuery.params)
    assert.match(plan, /CORRELATED SCALAR SUBQUERY/, `expected correlated top-K subquery: ${plan}`)
    assert.match(plan, /COVERING INDEX computer_actions_machine_at_id_idx/, `expected covering index seek: ${plan}`)
    assert.doesNotMatch(plan, /USE TEMP B-TREE FOR LAST TERM OF ORDER BY/, `covering index eliminates last-term sort: ${plan}`)
    assert.doesNotMatch(plan, /MULTI-INDEX OR/, `before cursor must use range upper bound: ${plan}`)
    collected.push(...res.actions.map(a => a.id))
    if (!res.nextCursor) break
    cursor = res.nextCursor
  }
  assert.deepEqual(collected, allExpected.map(r => r.id))

  // Filtered by kind, machineId, and after
  const rotated = await workspaceActions(d1Like, "owner", ws.id, { kind: "rotate", limit: 100 }, now)
  assert.deepEqual(rotated.actions.map(a => a.id), allExpected.filter(r => r.kind === "rotate").map(r => r.id))
  const onlyM2 = await workspaceActions(d1Like, "owner", ws.id, { machineId: m2.machineId, after: now - 35_000, limit: 100 }, now)
  assert.deepEqual(onlyM2.actions.map(a => a.id), allExpected.filter(r => r.machineId === m2.machineId && r.at > now - 35_000).map(r => r.id))
})

test("workspaceActions reads each action by rowid when the statistics date from a tiny table", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const now = Date.parse("2026-12-20T12:00:00Z")
  sqlite.exec("INSERT INTO workspaces (id, user_id, name, created_at) VALUES ('ws_p', 'owner', 'P', 1), ('ws_o', 'other', 'O', 1)")
  const addMachine = sqlite.prepare("INSERT INTO machines (id, workspace_id, name, token_hash, last_seen, created_at) VALUES (?, ?, ?, ?, 1, 1)")
  const addAction = sqlite.prepare("INSERT INTO computer_actions (machine_id, id, at, kind, actor, subject_kind, subject, outcome) VALUES (?, ?, ?, ?, 'recovery', 'thread', 's', 'ok')")
  const saved: { machineId: string; id: string; at: number; kind: "revive" | "rotate" }[] = []
  const fill = (machineId: string, from: number, to: number) => {
    for (let i = from; i < to; i++) {
      // Two computers share each time, so the order also depends on the id. Some actions are past the 30 days that are shown.
      const action = { machineId, id: `${String(i).padStart(5, "0")}-${machineId}`, at: now - i * 1_500_000, kind: i % 3 ? "revive" as const : "rotate" as const }
      addAction.run(action.machineId, action.id, action.at, action.kind)
      saved.push(action)
    }
  }
  for (const id of ["m1", "m2"]) {
    addMachine.run(id, "ws_p", id, id)
    fill(id, 0, 2)
  }
  sqlite.exec("ANALYZE")
  for (const [id, workspace] of [["m3", "ws_p"], ["m4", "ws_p"], ["m5", "ws_o"]] as const) addMachine.run(id, workspace, id, id)
  sqlite.exec("BEGIN")
  for (const id of ["m1", "m2"]) fill(id, 2, 2000)
  for (const id of ["m3", "m5"]) fill(id, 0, 2000)
  sqlite.exec("COMMIT")
  assert.equal(sqlite.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'computer_actions_machine_at_id_idx'").get()?.stat, "4 2 1 1", "the statistics are stale")

  const shown = saved.filter(action => action.machineId !== "m5" && action.at >= now - 30 * 86_400_000)
    .sort((a, b) => b.at - a.at || (b.id > a.id ? 1 : -1))
  const middle = shown[1000]!
  const before = `${middle.at}.${middle.id}`
  const older = (action: typeof middle) => action.at < middle.at || (action.at === middle.at && action.id < middle.id)
  for (const [label, query, matches] of [
    ["all", {}, () => true],
    ["limit", { limit: 100 }, () => true],
    ["before", { before }, older],
    ["after", { after: now - 20_000_000 }, action => action.at > now - 20_000_000],
    ["kind", { kind: "rotate" }, action => action.kind === "rotate"],
    ["computer", { machineId: "m2" }, action => action.machineId === "m2"],
    ["everything", { machineId: "m1", kind: "revive", after: now - 2_000_000_000, before, limit: 7 }, action =>
      action.machineId === "m1" && action.kind === "revive" && action.at > now - 2_000_000_000 && older(action)],
    ["computer without actions", { machineId: "m4" }, () => false],
    ["computer of another profile", { machineId: "m5" }, () => false],
    ["unknown computer", { machineId: "none" }, () => false],
  ] as [string, NonNullable<Parameters<typeof workspaceActions>[3]>, (action: typeof middle) => boolean][]) {
    logged.length = 0
    const page = await workspaceActions(db, "owner", "ws_p", query, now)
    const expected = shown.filter(matches), limit = query.limit ?? 50, last = expected[limit - 1]
    assert.deepEqual(page.actions, expected.slice(0, limit).map(action => ({
      ...action, actor: "recovery", subjectKind: "thread", subject: "s", cause: null, outcome: "ok", parentId: null, project: null,
    })), label)
    assert.equal(page.nextCursor, expected.length > limit ? `${last!.at}.${last!.id}` : null, label)

    const { sql, params } = logged.find(entry => entry.sql.includes('"computer_actions"'))!
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params as (string | number)[]) as { detail: string }[]).map(row => row.detail)
    assert.ok(plan.includes("SEARCH computer_actions USING INTEGER PRIMARY KEY (rowid=?)"), `${label}: ${plan.join(" | ")}`)
    assert.ok(plan.some(step => step.startsWith("SEARCH a2 USING COVERING INDEX computer_actions_machine_at_id_idx (machine_id=?")
      || (query.kind && step.startsWith("SEARCH a2 USING INDEX computer_actions_machine_at"))), `${label}: ${plan.join(" | ")}`)
    assert.ok(!plan.some(step => /^SCAN (computer_actions|a2)/.test(step)), `${label}: ${plan.join(" | ")}`)
  }
})

test("listTasks reads each run by rowid when the statistics date from a tiny table", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const { d1Like } = trackedBatches(db)
  const now = Date.parse("2026-12-20T12:00:00Z")
  sqlite.exec("INSERT INTO workspaces (id, user_id, name, created_at) VALUES ('ws_p', 'owner', 'P', 1), ('ws_o', 'other', 'O', 1)")
  const addTask = sqlite.prepare(`INSERT INTO webhooks (id, workspace_id, name, token_hash, prompt, provider, model, options, project, filters, max_per_hour, max_age_seconds, created_at, any_computer, schedule)
    VALUES (?, ?, ?, ?, 'p', 'claude', 'm', '{}', 'p', '[]', 20, 3600, ?, 1, ?)`)
  const addRun = sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, replay_key, state, runner, session_id, detail) VALUES (?, ?, ?, 'accepted', ?, 'started', 'claude', ?, 'd')")
  const saved: { taskId: string; id: string; at: number; replayKey: string | null; row: number }[] = []
  // "tied" has 5 runs at each time, so the 12 listed end in the middle of a tie. Ids run against the insertion order.
  const fill = (taskId: string, from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const at = now + (taskId === "tied" ? Math.floor(i / 5) : i) * 60_000
      const run = { taskId, id: `${String(9999 - i)}-${taskId}`, at, replayKey: i % 2 ? `schedule:${at + i}` : null, row: saved.length }
      addRun.run(run.id, taskId, at, run.replayKey, `s${i}`)
      saved.push(run)
    }
  }
  const schedule = JSON.stringify({ every: "day", at: "09:00", timezone: "UTC" })
  for (const [i, [id, workspace]] of ([["tied", "ws_p"], ["spread", "ws_p"], ["empty", "ws_p"], ["foreign", "ws_o"]] as const).entries()) {
    addTask.run(id, workspace, id, id, i, schedule)
  }
  for (const id of ["tied", "spread"]) fill(id, 0, 2)
  sqlite.exec("ANALYZE")
  sqlite.exec("BEGIN")
  for (const id of ["tied", "spread"]) fill(id, 2, 1503)
  fill("foreign", 0, 1503)
  sqlite.exec("COMMIT")
  const statistics = () => sqlite.prepare("SELECT stat FROM sqlite_stat1 WHERE idx = 'webhook_deliveries_webhook_at_idx'").get()?.stat
  assert.equal(statistics(), "4 2 2", "the statistics are stale")

  // The 12 newest, where a later row wins a tie. They are listed newest first, and tied runs in the order they were stored.
  const expected = ["tied", "spread", "empty"].map(taskId => ({
    id: taskId,
    runs: saved.filter(run => run.taskId === taskId).sort((a, b) => b.at - a.at || b.row - a.row).slice(0, 12)
      .sort((a, b) => b.at - a.at || a.row - b.row)
      .map(run => ({ id: run.id, at: run.at, scheduledFor: run.replayKey ? Number(run.replayKey.slice(9)) : null })),
  }))
  assert.deepEqual(expected.map(task => task.runs.length), [12, 12, 0])
  const short = ({ tasks }: Awaited<ReturnType<typeof listTasks>>) =>
    tasks.map(task => ({ id: task.id, runs: task.runs.map(({ id, at, scheduledFor }) => ({ id, at, scheduledFor })) }))
  // What these rows gave before the query changed. A new value makes every browser download its tasks again.
  const etag = 'W/"19ec5bd1f6c61a78469b32428358247ecef13c2b2604a9fb1442f2d0b545de0a"'

  for (const label of ["stale", "healthy"]) {
    if (label === "healthy") {
      sqlite.exec("ANALYZE")
      assert.match(String(statistics()), /^4509 1503 /)
    }
    logged.length = 0
    const list = await listTasks(d1Like, "owner", "ws_p")
    assert.deepEqual(short(list), expected, label)
    assert.deepEqual(await listTasksResponse(d1Like, "owner", "ws_p"), { status: 200, etag, body: list }, label)
    assert.deepEqual(await listTasksResponse(d1Like, "owner", "ws_p", etag), { status: 304, etag }, label)
    assert.deepEqual(await listTasksResponse(d1Like, "owner", "ws_p", 'W/"old"'), { status: 200, etag, body: list }, label)

    const reads = logged.filter(entry => entry.sql.includes('"webhook_deliveries"'))
    assert.equal(reads.length, 5, label)
    for (const { sql, params } of reads) {
      const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params as (string | number)[]) as { detail: string }[]).map(row => row.detail)
      assert.ok(plan.includes("SEARCH webhook_deliveries USING INTEGER PRIMARY KEY (rowid=?)"), `${label}: ${plan.join(" | ")}`)
      assert.ok(plan.some(step => step.startsWith("SEARCH recent USING COVERING INDEX webhook_deliveries_webhook_at_idx (webhook_id=?")), `${label}: ${plan.join(" | ")}`)
      assert.ok(!plan.some(step => /^SCAN (webhook_deliveries|recent)/.test(step)), `${label}: ${plan.join(" | ")}`)
    }
  }
})

test("ep_ tokens verify read-only in 1 D1 trip with 0 writes, index seeks, and metered fallback", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const keys = testKeys(db)
  const auth = testAuth(db)
  const explain = (query: string, params: unknown[]) =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params as (string | number | null)[]) as { detail: string }[]).map(r => r.detail).join(" | ")

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "guest", name: "Guest", email: "guest@example.org", emailVerified: true },
  ])
  const ws = await createWorkspace(db, "owner", "Personal")
  const guestWs = await createWorkspace(db, "guest", "Guest")
  const ownerLib = await skillLibrary(db, "owner", ws.id)
  const guestLib = await skillLibrary(db, "guest", guestWs.id)
  const folder = { name: "notes", body: "---\nname: notes\ndescription: First\n---\nBody", files: { "a.md": "hello" } }
  const { itemId } = await ownerLib.run({ action: "publish", ...folder })
  await ownerLib.run({ action: "share", itemId, email: "guest@example.org", role: "read" })
  const [inv] = (await guestLib.list()).invitations
  const { itemId: guestItemId } = await guestLib.run({ action: "accept", invitationId: inv!.id, version: 1 })

  await createOrganization(auth.api, "owner", "acme")
  const signedIn = auth.as("owner")
  const { itemId: orgItemId } = await organizationRequest(db, signedIn, "owner", ws.id, {
    action: "skills", slug: "acme", input: { action: "publish", ...folder },
  }) as { itemId: string }
  const cli = await organizationRequest(db, signedIn, "owner", ws.id, { action: "cli-token" }) as { id: string; token: string }
  const agent = await organizationRequest(db, signedIn, "owner", ws.id, {
    action: "agent-token", slug: "acme", name: "Bot", itemIds: [orgItemId],
  }) as { id: string; token: string }
  const skillTok = await skillTokenRequest(db, keys, "owner", ws.id, { action: "token", itemId })
  const guestTok = await skillTokenRequest(db, keys, "guest", guestWs.id, { action: "token", itemId: guestItemId })
  const wsWideTok = await skillTokenRequest(db, keys, "owner", ws.id, { action: "token" })
  const { token: machineToken } = await pairComputer(db, "owner", ws.id, "Laptop")

  // Seed noise rows across all joined tables so ANALYZE reflects a realistic DB and chooses index seeks.
  const now = Date.now()
  sqlite.exec("BEGIN")
  const insUser = sqlite.prepare("INSERT INTO user (id, name, email, email_verified) VALUES (?,?,?,1)")
  const insWs = sqlite.prepare("INSERT INTO workspaces (id, user_id, name, import_profile, revision, created_at) VALUES (?,?,?,?,1,?)")
  const insItem = sqlite.prepare("INSERT INTO items (id, workspace_id, kind, name, body, files, digest, publisher, updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
  const insGrant = sqlite.prepare("INSERT INTO skill_grants (id, item_id, email, role) VALUES (?,?,?,'read')")
  const insKey = sqlite.prepare("INSERT INTO apikey (id, config_id, reference_id, key, enabled, created_at, updated_at, metadata) VALUES (?,?,?,?,1,?,?,?)")
  for (let i = 0; i < 60; i++) {
    insUser.run(`u_noise_${i}`, `Noise ${i}`, `noise${i}@example.org`)
    insWs.run(`ws_noise_${i}`, `u_noise_${i}`, `W${i}`, `W${i}`, now)
    insItem.run(`it_noise_${i}`, `ws_noise_${i}`, "skill", `n${i}`, "---\nname: n\n---\nb", "{}", `sha256:noise_${i}`, `noise${i}@example.org`, now)
    insGrant.run(`gr_noise_${i}`, `it_noise_${i}`, `rec${i}@example.org`)
  }
  for (let i = 0; i < 200; i++) insKey.run(`ak_noise_${i}`, "skill", "guest", `noise_hash_${i}`, now, now, "{}")
  sqlite.exec("COMMIT")
  sqlite.exec("ANALYZE")

  const changes = () => (sqlite.prepare("select total_changes() c").get() as { c: number }).c

  // 1. releaseForToken (skill token, shared skill token, agent token): 1 query, 0 writes, zero table SCANs
  for (const [label, bearer, id] of [
    ["personal skill", `Bearer ${skillTok.token}`, itemId],
    ["shared skill", `Bearer ${guestTok.token}`, guestItemId],
    ["agent skill", `Bearer ${agent.token}`, orgItemId],
  ] as const) {
    logged.length = 0
    const beforeChanges = changes()
    const rel = await releaseForToken(db, keys, bearer, id, 1)
    assert.equal(rel.itemId, id, label)
    assert.equal(rel.files["a.md"], "hello", label)
    assert.equal(logged.length, 1, `${label} should take 1 D1 query`)
    assert.equal(changes() - beforeChanges, 0, `${label} must perform 0 writes`)
    const plan = explain(logged[0]!.sql, logged[0]!.params)
    assert.doesNotMatch(plan, /\bSCAN /, `${label} must use index seeks only: ${plan}`)
  }

  // 2. readAgentRelease by { slug, name } and organizationCliUser and skillToken: 1 query, 0 writes each
  for (const [label, fn] of [
    ["readAgentRelease(slug+name)", () => readAgentRelease(db, keys, `Bearer ${agent.token}`, { slug: "acme", name: "notes" }, 1)],
    ["organizationCliUser", () => organizationCliUser(db, keys, `Bearer ${cli.token}`, ws.id, { action: "list" })],
    ["skillToken", () => skillToken(db, keys, `Bearer ${skillTok.token}`)],
  ] as const) {
    logged.length = 0
    const beforeChanges = changes()
    await fn()
    assert.equal(logged.length, 1, `${label} should take 1 D1 query`)
    assert.equal(changes() - beforeChanges, 0, `${label} must perform 0 writes`)
  }
  const keyRow = (await db.select().from(apikey).where(eq(apikey.id, skillTok.id)))[0]!
  assert.equal(keyRow.lastRequest, null)

  // 3. Edge cases: wrong prefix, wrong config, workspace-wide token on release, member denied, missing release/item
  await assert.rejects(releaseForToken(db, keys, `Bearer ${machineToken}`, itemId, 1), { status: 401 })
  await assert.rejects(releaseForToken(db, keys, `Bearer ${cli.token}`, itemId, 1), { status: 401 })
  await assert.rejects(releaseForToken(db, keys, `Bearer ${wsWideTok.token}`, itemId, 1), { status: 401 })
  await assert.rejects(releaseForToken(db, keys, `Bearer ${skillTok.token}`, itemId, 1, () => false), { status: 401 })
  // Agent token does not require allowMember
  assert.equal((await releaseForToken(db, keys, `Bearer ${agent.token}`, orgItemId, 1, () => false)).itemId, orgItemId)
  await assert.rejects(releaseForToken(db, keys, `Bearer ${skillTok.token}`, itemId, 99), { status: 404 })
  await assert.rejects(releaseForToken(db, keys, `Bearer ${agent.token}`, orgItemId, 99), { status: 404 })
  await assert.rejects(releaseForToken(db, keys, `Bearer ${agent.token}`, itemId, 1), { status: 401 })

  // 4. Metered key (remaining != null) falls back to verifyApiKey and decrements until exhausted
  await db.update(apikey).set({ remaining: 2 }).where(eq(apikey.id, skillTok.id))
  assert.equal((await releaseForToken(db, keys, `Bearer ${skillTok.token}`, itemId, 1)).itemId, itemId)
  assert.equal((await db.select({ remaining: apikey.remaining }).from(apikey).where(eq(apikey.id, skillTok.id)))[0]!.remaining, 1)
  assert.equal((await skillToken(db, keys, `Bearer ${skillTok.token}`)).itemId, itemId)
  assert.equal((await db.select({ remaining: apikey.remaining }).from(apikey).where(eq(apikey.id, skillTok.id)))[0]!.remaining, 0)
  await assert.rejects(releaseForToken(db, keys, `Bearer ${skillTok.token}`, itemId, 1), { status: 401 })

  // 5. Disabled and expired keys reject with 401
  await db.update(apikey).set({ remaining: null, enabled: false }).where(eq(apikey.id, skillTok.id))
  await assert.rejects(releaseForToken(db, keys, `Bearer ${skillTok.token}`, itemId, 1), { status: 401 })
  await db.update(apikey).set({ enabled: true, expiresAt: new Date(Date.now() - 1000) }).where(eq(apikey.id, skillTok.id))
  await assert.rejects(releaseForToken(db, keys, `Bearer ${skillTok.token}`, itemId, 1), { status: 401 })
})

test("fleetLimitationsResponse ETag 304 skips rows blobs and invalidates on snapshot, machine, and query changes", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const { d1Like, batchSizes } = trackedBatches(db)
  const now = Date.parse("2026-12-20T12:00:00Z")
  const day = "2026-12-20"
  const ws = await createWorkspace(d1Like, "owner", "Work")
  const m1 = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  const m2 = await pairComputer(d1Like, "owner", ws.id, "Desktop")
  const row = { server: "drop", tool: "publish", feedback_type: "issue" as const, reports: 2, completed: 1, blocked: 1 }
  await saveLimitationsFromToken(d1Like, byId(m1.machineId), { day, updatedAt: now, limitations: { version: 1, rows: [row] } }, now)

  // Cold 200: 1 batch RPC
  logged.length = 0
  batchSizes.length = 0
  const first = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", null, now)
  assert.equal(first.status, 200)
  assert.equal(batchSizes.length, 1)
  assert.match(first.etag, /^W\/"[0-9a-f]{64}"$/)

  // Warm 304: 1 batch RPC, NEVER selects limitation_days.rows
  logged.length = 0
  batchSizes.length = 0
  const hit = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", first.etag, now)
  assert.equal(hit.status, 304)
  assert.equal(hit.etag, first.etag)
  assert.equal(batchSizes.length, 1)
  for (const q of logged) assert.equal(q.sql.includes('"rows"'), false, `304 must not read rows: ${q.sql}`)

  // Stranger with valid ETag still gets 404
  await assert.rejects(fleetLimitationsResponse(d1Like, "stranger", ws.id, { days: 7, page: 1 }, "console", first.etag, now), { status: 404 })

  // Query param change invalidates ETag
  const diffQuery = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 30, page: 1 }, "console", first.etag, now)
  assert.equal(diffQuery.status, 200)
  assert.notEqual(diffQuery.etag, first.etag)

  // Snapshot update invalidates ETag
  await saveLimitationsFromToken(d1Like, byId(m1.machineId), { day, updatedAt: now + 1000, limitations: { version: 1, rows: [{ ...row, reports: 4 }] } }, now + 1000)
  const afterUpload = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", first.etag, now + 1000)
  assert.equal(afterUpload.status, 200)
  assert.equal(afterUpload.body.rows[0].reports, 4)
  assert.notEqual(afterUpload.etag, first.etag)

  // Machine rename invalidates ETag (even with 0 snapshots on that machine!)
  await updateMachine(d1Like, "owner", ws.id, m2.machineId, { name: "Studio" })
  const afterRename = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", afterUpload.etag, now + 1000)
  assert.equal(afterRename.status, 200)
  assert.ok(afterRename.body.machines.some(m => m.name === "Studio"))
  assert.notEqual(afterRename.etag, afterUpload.etag)

  // Machine restricted to skillsOnly invalidates ETag and returns 400 when filtered on that machine
  const scoped = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1, machineId: m2.machineId }, "console", null, now + 1000)
  assert.equal(scoped.status, 200)
  await restrictToSkillsFromToken(d1Like, byId(m2.machineId))
  const afterRestrict = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", afterRename.etag, now + 1000)
  assert.equal(afterRestrict.status, 200)
  assert.equal(afterRestrict.body.machines.length, 1)
  await assert.rejects(fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1, machineId: m2.machineId }, "console", scoped.etag, now + 1000), { status: 400 })
  await removeMachine(d1Like, "owner", ws.id, m1.machineId)
  const afterRemove = await fleetLimitationsResponse(d1Like, "owner", ws.id, { days: 7, page: 1 }, "console", afterRestrict.etag, now + 1000)
  assert.equal(afterRemove.status, 200)
  assert.equal(afterRemove.body.machines.length, 0)
})

test("skillLibrary grants and invitations avoid SCAN items via covering index EXISTS", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const explain = (query: string, params: unknown[]) =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params as (string | number | null)[]) as { detail: string }[]).map(r => r.detail).join(" | ")

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "guest", name: "Guest", email: "guest@example.org", emailVerified: true },
  ])
  const ws = await createWorkspace(db, "owner", "Work")
  const guestWs = await createWorkspace(db, "guest", "Guest")
  const ownerLib = await skillLibrary(db, "owner", ws.id)
  const guestLib = await skillLibrary(db, "guest", guestWs.id)
  const { itemId } = await ownerLib.run({ action: "publish", name: "shared", body: "---\nname: shared\ndescription: s\n---\nb", files: {} })

  // Seed 200 items with grant_id = NULL and 20 grants so LEFT JOIN would SCAN items after ANALYZE
  const now = Date.now()
  sqlite.exec("BEGIN")
  const insItem = sqlite.prepare("INSERT INTO items (id, workspace_id, kind, name, body, updated_at) VALUES (?,?,?,?,?,?)")
  for (let i = 0; i < 200; i++) insItem.run(`it_pad_${i}`, ws.id, "skill", `pad-${i}`, "b", now)
  const insGrant = sqlite.prepare("INSERT INTO skill_grants (id, item_id, email, role) VALUES (?,?,?,'read')")
  for (let i = 0; i < 20; i++) insGrant.run(`gr_pad_${i}`, itemId, `u${i}@example.org`)
  sqlite.exec("COMMIT")
  await ownerLib.run({ action: "share", itemId, email: "guest@example.org", role: "read" })
  sqlite.exec("ANALYZE")

  logged.length = 0
  const details = await ownerLib.show(itemId)
  assert.equal(details.grants.length, 21)
  assert.equal(details.grants.find(g => g.email === "guest@example.org")?.accepted, false)
  const grantsQuery = logged.find(q => q.sql.includes('"skill_grants"'))!
  const grantsPlan = explain(grantsQuery.sql, grantsQuery.params)
  assert.doesNotMatch(grantsPlan, /SCAN items/, `show grants must not SCAN items: ${grantsPlan}`)
  assert.match(grantsPlan, /COVERING INDEX sqlite_autoindex_items_2/, `expected covering grant_id index: ${grantsPlan}`)

  logged.length = 0
  const guestList = await guestLib.list()
  assert.equal(guestList.invitations.length, 1)
  const invQuery = logged.find(q => q.sql.includes('"skill_grants"') && q.sql.includes('not exists'))!
  const invPlan = explain(invQuery.sql, invQuery.params)
  assert.doesNotMatch(invPlan, /SCAN items/, `list invitations must not SCAN items: ${invPlan}`)
  assert.match(invPlan, /COVERING INDEX sqlite_autoindex_items_2/, `expected covering grant_id index: ${invPlan}`)

  // Accept invitation -> accepted flips to true in show and disappears from guest invitations
  await guestLib.run({ action: "accept", invitationId: guestList.invitations[0]!.id, version: 1 })
  assert.equal((await ownerLib.show(itemId)).grants.find(g => g.email === "guest@example.org")?.accepted, true)
  assert.equal((await guestLib.list()).invitations.length, 0)
})

test("saveItem skips preferenceSelection on non-preference updates while still protecting managed preferences, and teleproxy avoids redundant machines reads", async () => {
  const queries: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { queries.push({ sql, params }) } })
  const { d1Like, batchSizes } = trackedBatches(db)
  const reset = () => { queries.length = 0; batchSizes.length = 0 }
  const rpcs = () => queries.length - batchSizes.reduce((sum, size) => sum + size, 0) + batchSizes.length

  const ws = await createWorkspace(d1Like, "owner", "Personal")
  const primary = await pairComputer(d1Like, "owner", ws.id, "Server")
  await setPrimary(d1Like, "owner", ws.id, primary.machineId, null)
  const skill = await saveItem(d1Like, "owner", ws.id, { kind: "skill", name: "draft", body: "---\nname: draft\n---\nv1" })
  const conn = await saveItem(d1Like, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  await saveInventory(d1Like, "owner", ws.id, {
    profile: "Personal", version: 0,
    apps: [{ slug: "docs", name: "Docs", connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  const prefBody = readPreference([{ status: "direct", name: "Docs" }], "Personal", primary.machineId)!
  const pref = await saveItem(d1Like, "owner", ws.id, {
    kind: "instruction", name: readPreferenceName, body: prefBody, profile: "Personal", machineId: primary.machineId,
  })

  // Updating a skill skips preferenceSelection (0 SELECTs on items before UPDATE; 3 RPCs: ownWorkspace, history merge, write batch)
  reset()
  await saveItem(d1Like, "owner", ws.id, { id: skill.id, version: skill.version, kind: "skill", name: "draft", body: "---\nname: draft\n---\nv2" })
  assert.equal(queries.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 0)
  assert.equal(rpcs(), 3)

  // Updating a connection also skips preferenceSelection
  reset()
  await saveItem(d1Like, "owner", ws.id, { id: conn.id, version: conn.version, kind: "connection", name: "Docs", body: "https://docs.example.org/mcp?v=2" })
  assert.equal(queries.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 0)
  assert.equal(rpcs(), 3)

  // Trying to overwrite a managed read-preference by changing kind or name is STILL refused with 409
  await assert.rejects(
    saveItem(d1Like, "owner", ws.id, { id: pref.id, version: pref.version, kind: "skill", name: "hijacked", body: "nope" }),
    { status: 409, message: /Refresh the verified reads/ },
  )
  await assert.rejects(
    saveItem(d1Like, "owner", ws.id, { id: pref.id, version: pref.version, kind: "instruction", name: "renamed.md", body: "nope" }),
    { status: 409, message: /Refresh the verified reads/ },
  )

  // Teleproxy report via teleproxyPrimary + deviceQuota(workspaceId): 2 RPCs steady-state and no machines re-read in deviceQuota
  const now = Date.now()
  const account = { id: "0".repeat(32), name: "A", provider: "codex" as const, state: "ready" as const, eligible: true, credits: true, checkedAt: now, activity: [] }
  const authHeader = `Bearer ${primary.token}`
  const p0 = await teleproxyPrimary(d1Like, authHeader, "owner")
  await deviceQuota(d1Like, p0.machineId, { action: "report", snapshot: "snap-init", accounts: [account] }, p0.workspaceId)

  reset()
  const p1 = await teleproxyPrimary(d1Like, authHeader, "owner")
  await deviceQuota(d1Like, p1.machineId, { action: "report", snapshot: "snap-steady", accounts: [account] }, p1.workspaceId)
  assert.equal(rpcs(), 2) // 1 teleproxyPrimary + 1 batch(prev reports + upsert)
  assert.equal(queries.filter(q => q.sql.includes('from "machines"')).length, 1)

  // Teleproxy finish with workspaceId skips redundant machines lookup
  const queued = await queueReset(d1Like, "owner", ws.id, "owner", { snapshot: "snap-steady", account: account.id })
  await deviceQuota(d1Like, p1.machineId, { action: "claim", snapshot: "snap-steady" }, p1.workspaceId)
  reset()
  await deviceQuota(d1Like, p1.machineId, { action: "finish", request: queued.id, report: null, outcome: "not_applied" }, p1.workspaceId)
  assert.equal(queries.filter(q => q.sql.includes('from "machines"')).length, 0)

  // workspaceLimitations skips parsing workflow_days JSON when no limitations match the filter
  const day = new Date(now).toISOString().slice(0, 10)
  await saveWorkflowsFromToken(d1Like, byId(primary.machineId), {
    day, updatedAt: now,
    workflows: {
      version: 1,
      rows: [{
        source: "gateway", intent: "read", actor: "agent", server: "drop", tool: "read",
        runs: 2, attempts: 2, failures: 0, failedRuns: 0, recoveredRuns: 0, unknown: 0, skipped: 0, repeatedRuns: 0,
        confirmed: 2, pending: 0, unattributed: 0, emptySearches: 0, toolErrors: 0, transportErrors: 0, durationMs: 100,
      }],
    },
  }, now)
  const origParse = JSON.parse
  let parseCalls = 0
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { parseCalls++; return origParse(...args) }) as typeof JSON.parse
  try {
    const emptyLim = await workspaceLimitations(d1Like, "owner", { id: ws.id, days: 7, server: "nonexistent" }, now)
    assert.deepEqual(emptyLim.rows, [])
    assert.deepEqual(emptyLim.observed.rows, [])
    assert.equal(emptyLim.observed.coverage.reportingMachines, 1)
    assert.equal(parseCalls, 0)
  } finally {
    JSON.parse = origParse
  }
})

test("getDoctorWorkspace reads frontmatter-only skill bodies and bodyLength while matching full doctorReport across edge cases", async () => {
  const db = testDb()
  const ws = await createWorkspace(db, "owner", "DoctorEdge")
  await pairComputer(db, "owner", ws.id, "Laptop")

  const cases: { kind: "skill" | "instruction"; name: string; body: string }[] = [
    { kind: "skill", name: "normal", body: `---\nname: normal\ndescription: Short desc\n---\n${"a".repeat(12_000)}` },
    { kind: "skill", name: "long-skill", body: `---\nname: long-skill\ndescription: Very long skill\n---\n${"b".repeat(45_000)}` },
    { kind: "skill", name: "crlf-skill", body: `---\r\nname: crlf-skill\r\ndescription: CRLF desc\r\n---\r\n${"c".repeat(42_000)}` },
    { kind: "skill", name: "bom-skill", body: `\uFEFF---\nname: bom-skill\ndescription: BOM desc\n---\n${"d".repeat(6_000)}` },
    { kind: "skill", name: "dash-inside-yaml", body: `---\nname: dash-inside-yaml\ndescription: |\n  ---not-a-fence\n  real description\n---\n${"e".repeat(10_000)}` },
    { kind: "skill", name: "huge-frontmatter", body: `---\nname: huge-frontmatter\nnotes: "${"n".repeat(5_000)}"\ndescription: Past 4KB frontmatter\n---\n${"f".repeat(45_000)}` },
    { kind: "skill", name: "unclosed-frontmatter", body: `---\nname: unclosed\ndescription: Never closed\n${"g".repeat(45_000)}` },
    { kind: "skill", name: "no-frontmatter", body: `# Just markdown\n${"h".repeat(8_000)}` },
    { kind: "skill", name: "eof-short", body: "---\nname: eof-short\ndescription: Ends at EOF\n---" },
    { kind: "skill", name: "eof-long", body: `---\nname: eof-long\nnotes: "${"m".repeat(5_000)}"\ndescription: Long EOF\n---` },
    { kind: "instruction", name: "rules.md", body: "i".repeat(20_000) },
  ]
  for (const item of cases) await saveItem(db, "owner", ws.id, item)

  const full = await getWorkspace(db, "owner", ws.id)
  const doc = await getDoctorWorkspace(db, "owner", ws.id)

  // Verify wire payloads are trimmed dramatically while full doctorReport matches bit-for-bit.
  const fullBytes = full.items.reduce((sum, item) => sum + item.body.length, 0)
  const docBytes = doc.items.reduce((sum, item) => sum + item.body.length, 0)
  assert.ok(docBytes * 10 < fullBytes, `expected >10x body reduction, got ${docBytes} vs ${fullBytes}`)
  assert.equal(doc.items.find(item => item.name === "rules.md")?.body, "")
  assert.equal(doc.items.find(item => item.name === "unclosed-frontmatter")?.body, "")
  assert.equal(doc.items.find(item => item.name === "no-frontmatter")?.body, "")
  assert.ok((doc.items.find(item => item.name === "long-skill")?.body.length ?? 0) < 100)

  const now = Date.parse("2026-12-20T12:00:00Z")
  assert.deepEqual(doctorReport(doc, now), doctorReport(full, now))
  const report = doctorReport(doc, now)
  const longTitles = report.findings.filter(f => f.title.endsWith(" is long")).map(f => f.title).sort()
  assert.deepEqual(longTitles, ["crlf-skill is long", "huge-frontmatter is long", "long-skill is long", "unclosed-frontmatter is long"])
  const missingDescTitles = report.findings.filter(f => f.title.endsWith(" has no description")).map(f => f.title).sort()
  assert.deepEqual(missingDescTitles, ["no-frontmatter has no description", "unclosed-frontmatter has no description"])
})

test("getDoctorWorkspace leaves shared agent file text in the database while matching full doctorReport", async () => {
  const { db, queries, reset } = trackedDb()
  const ws = await createWorkspace(db, "owner", "DoctorAgentFiles")
  await saveItem(db, "owner", ws.id, { kind: "instruction", name: "style.md", body: "Be concise." })
  const text = `shared-text "quoted" \\ \n é 日本 🧪 \0 ${"x".repeat(24_000)}`
  const indexes = [{ project: "~/app", file: "MEMORY.md", text }, { file: "notes.md", text, truncated: true }]
  const reports: Record<string, AgentFiles | null> = {
    shared: [
      { agent: "codex", instructions: { path: "~/.codex/AGENTS.md", exists: true, everyplace: true, bytes: 24_000, lines: 3, text, truncated: true } },
      { agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, text }, memory: { path: "~/.claude/projects", inInstructions: true, folders: 2, files: 7, bytes: 48_000, indexes } },
    ],
    held: [
      { agent: "codex", instructions: { path: "~/.codex/AGENTS.md", exists: true, held: "symlink", text } },
      { agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: false, held: "removed" } },
    ],
    errors: [
      { agent: "codex", error: "EACCES" },
      { agent: "claude", error: "EACCES", memory: { path: "~/é 🧪 \"m\"", folders: 1, files: 2, bytes: 10, indexes } },
    ],
    unshared: [
      { agent: "codex", instructions: { path: "~/.codex/AGENTS.md", exists: false } },
      { agent: "claude", instructions: { path: "~/.claude/CLAUDE.md", exists: true, withheld: true }, memory: { path: "~/.claude/projects", folders: 0, files: 0, bytes: 0, indexes: [] } },
      { agent: "gemini" },
    ],
    empty: [],
    never: null,
  }
  for (const [name, agentFiles] of Object.entries(reports)) {
    const { machineId } = await pairComputer(db, "owner", ws.id, name)
    await db.update(everyplaceMachines).set({ agentFiles, revision: 1 }).where(eq(everyplaceMachines.id, machineId))
  }

  const full = await getWorkspace(db, "owner", ws.id)
  reset()
  const doc = await getDoctorWorkspace(db, "owner", ws.id)
  const query = queries.find(statement => statement.includes("agent_files"))!
  const read = JSON.stringify(sqliteClient(db).prepare(query).all(ws.id))
  assert.ok(read.length < 8_000, `Doctor read ${read.length} bytes`)
  assert.doesNotMatch(read, /shared-text|indexes/)

  // Only the text and the indexes go: every other key stays, and a missing one stays missing.
  for (const machine of doc.machines) {
    const expected = structuredClone(reports[machine.name]!)
    for (const entry of expected ?? []) {
      delete entry.instructions?.text
      delete entry.memory?.indexes
    }
    assert.deepEqual(machine.agentFiles, expected, machine.name)
  }
  const report = doctorReport(doc)
  assert.deepEqual(report, doctorReport(full))
  assert.deepEqual(Object.fromEntries(report.computers.map(computer => [computer.name, computer.agents.map(agent => [agent.id, agent.instructions, agent.memoryFiles])])), {
    shared: [["codex", "managed", undefined], ["claude", "local", 7]],
    held: [["codex", "symlink", undefined], ["claude", "removed", undefined]],
    errors: [["codex", "unreadable", undefined], ["claude", undefined, 2]],
    unshared: [["codex", "missing", undefined], ["claude", "local", 0], ["gemini", undefined, undefined]],
    empty: [],
    never: [],
  })
  assert.deepEqual(report.findings.filter(finding => finding.view === "instructions").map(finding => finding.title).sort(), ["Review instructions on errors", "Review instructions on held"])
})

test("30d usage skills/plugin summaries skip json_each and usageMetaQuery while 90d models stays on SQL", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const { d1Like, batchSizes } = trackedBatches(db)
  const now = Date.parse("2026-12-20T12:00:00Z")
  const ws = await createWorkspace(d1Like, "owner", "Work")
  const m = await pairComputer(d1Like, "owner", ws.id, "Laptop")
  await saveUsageFromToken(d1Like, byId(m.machineId), {
    day: "2026-12-20",
    updatedAt: now,
    rows: [
      { kind: "model", source: "claude", name: "claude-opus-4-6", server: "", calls: 2, errors: 0, timed: 0, durationMs: 0, tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 } },
      { kind: "skill", name: "review", server: "", calls: 3, errors: 1, timed: 3, durationMs: 300 },
      { kind: "mcp", name: "issues", server: "github", calls: 4, errors: 0, timed: 4, durationMs: 200 },
    ],
  }, now)

  // Cold 30d skills: 1 batch of 2 statements (ownWorkspace + rawSnapshots), zero json_each
  logged.length = 0
  batchSizes.length = 0
  const skills = await workspaceUsageResponse(d1Like, "owner", ws.id, { days: 30, summary: "skills" }, null, now)
  assert.equal(skills.status, 200)
  assert.deepEqual(batchSizes, [2])
  assert.equal(logged.some(q => q.sql.includes("json_each")), false)
  assert.equal(logged.some(q => q.sql.includes("count(*)")), false)

  // Cold 30d plugin: 1 batch of 2 statements, zero json_each
  logged.length = 0
  batchSizes.length = 0
  const plugin = await workspaceUsageResponse(d1Like, "owner", ws.id, { days: 30, summary: "plugin", kind: "skill", names: ["review"] }, null, now)
  assert.equal(plugin.status, 200)
  assert.deepEqual(batchSizes, [2])
  assert.equal(logged.some(q => q.sql.includes("json_each")), false)

  // Warm 304 still skips reading rows blobs
  logged.length = 0
  batchSizes.length = 0
  assert.equal((await workspaceUsageResponse(d1Like, "owner", ws.id, { days: 30, summary: "skills" }, skills.etag, now)).status, 304)
  assert.equal(logged.some(q => q.sql.includes('"rows"')), false)

  // Cold 30d models: 1 batch of 2 statements (ownWorkspace + rawSnapshots), zero json_each and zero count(*)
  logged.length = 0
  batchSizes.length = 0
  const models30 = await workspaceUsageResponse(d1Like, "owner", ws.id, { days: 30, summary: "models" }, null, now)
  assert.equal(models30.status, 200)
  assert.deepEqual(batchSizes, [2])
  assert.equal(logged.some(q => q.sql.includes("json_each")), false)
  assert.equal(logged.some(q => q.sql.includes("count(*)")), false)
  assert.equal((await workspaceUsageResponse(d1Like, "owner", ws.id, { days: 30, summary: "models" }, models30.etag, now)).status, 304)

  // Cold 90d models stays on SQL json_each
  logged.length = 0
  batchSizes.length = 0
  const models = await workspaceUsageResponse(d1Like, "owner", ws.id, { days: 90, summary: "models" }, null, now)
  assert.equal(models.status, 200)
  assert.deepEqual(batchSizes, [3])
  assert.equal(logged.some(q => q.sql.includes("json_each")), true)
  assert.deepEqual("body" in models30 && models30.body, "body" in models && models.body)
})

test("device endpoints authenticate inline via machineWhere in 1 D1 trip with zero writes on 401/403", async () => {
  const authDb = testDb()
  const sqlite = sqliteClient(authDb)
  const queries: { sql: string; params: unknown[] }[] = []
  let batchCalls = 0
  let batchQueriesCount = 0
  const client = {
    prepare(sql: string) {
      return {
        bind(...params: (string | number | null)[]) {
          queries.push({ sql, params })
          const stmt = sqlite.prepare(sql)
          return {
            async raw() { stmt.setReturnArrays(true); return stmt.all(...params) },
            async all() { return { results: stmt.all(...params) } },
            async run() { return stmt.run(...params) },
          }
        },
      }
    },
    async batch(items: { all(): Promise<unknown> }[]) {
      batchCalls++
      batchQueriesCount += items.length
      const out = []
      for (const item of items) out.push(await item.all())
      return out
    },
  }
  const d1 = drizzleD1(client as unknown as Parameters<typeof drizzleD1>[0]) as unknown as Db
  const reset = () => { queries.length = 0; batchCalls = 0; batchQueriesCount = 0 }
  const rpcs = () => queries.length - batchQueriesCount + batchCalls
  const changes = () => (sqlite.prepare("select total_changes() c").get() as { c: number }).c

  const ws = await createWorkspace(authDb, "owner", "Work")
  const m1 = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const m2 = await pairComputer(authDb, "owner", ws.id, "Desktop")
  const skillsOnly = await pairComputer(authDb, "owner", ws.id, "SkillsOnly")
  await restrictToSkillsFromToken(authDb, byId(skillsOnly.machineId))
  const disabled = await pairComputer(authDb, "owner", ws.id, "Disabled")
  const expired = await pairComputer(authDb, "owner", ws.id, "Expired")
  const removed = await pairComputer(authDb, "owner", ws.id, "Removed")
  sqlite.prepare("UPDATE apikey SET enabled = 0 WHERE json_extract(metadata, '$.machineId') = ?").run(disabled.machineId)
  sqlite.prepare("UPDATE apikey SET expires_at = ? WHERE json_extract(metadata, '$.machineId') = ?").run(Date.now() - 10_000, expired.machineId)
  await removeMachine(authDb, "owner", ws.id, removed.machineId)

  await updateMachine(authDb, "owner", ws.id, m2.machineId, { cua: { preference: "preferred", instructions: "Use browser" } })
  sqlite.prepare("UPDATE machines SET discovery_id = 'ts_disc1' WHERE id = ?").run(m1.machineId)
  const wh = await createWebhook(authDb, "owner", {
    id: ws.id, name: "Hook", prompt: "Run", provider: "claude", model: "claude-opus-4-6",
    options: {}, project: "/repo", filters: [], maxPerHour: 20, maxAgeSeconds: 3600,
  })

  const auth1 = `Bearer ${m1.token}`
  const auth2 = `Bearer ${m2.token}`
  const authSkills = `Bearer ${skillsOnly.token}`
  const badAuths = [null, "", "Bearer nope", "Bearer lo_unknown", `Bearer ${disabled.token}`, `Bearer ${expired.token}`, `Bearer ${removed.token}`]
  const now = Date.parse("2026-12-20T12:00:00Z")
  const day = "2026-12-20"
  const rev64 = "a".repeat(64)
  const uuid = "00000000-0000-4000-8000-000000000001"
  const jobReport = { reportedAt: now, liveCount: 0, queue: [], recent: [], days: [], projects: [] }

  // 1. saveUsageFromToken: 1 D1 trip, stale returns false, bad tokens 401 with 0 writes
  reset()
  assert.deepEqual(await saveUsageFromToken(d1, auth1, { day, updatedAt: now, rows: [] }, now), { stored: true })
  assert.equal(rpcs(), 1)
  assert.deepEqual(await saveUsageFromToken(d1, auth1, { day, updatedAt: now, rows: [] }, now), { stored: false })
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(saveUsageFromToken(d1, bad, { day, updatedAt: now + 1000, rows: [] }, now + 1000), { status: 401 })
    assert.equal(changes() - before, 0)
  }

  // 2. saveActionsFromToken (epoch, upload, clear): 1 D1 trip each, 409 on stale epoch, 401 with 0 writes
  reset()
  assert.deepEqual(await saveActionsFromToken(d1, auth1, { epoch: true }, now), { epoch: 0 })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await saveActionsFromToken(d1, auth1, {
    epoch: 0, actions: [{ id: uuid, at: now, kind: "revive", actor: "recovery", subjectKind: "thread", subject: rev64, outcome: "ok" }],
  }, now), { ok: true })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await saveActionsFromToken(d1, auth1, { clear: true }, now), { ok: true })
  assert.equal(rpcs(), 1)
  await assert.rejects(saveActionsFromToken(d1, auth1, {
    epoch: 0, actions: [{ id: uuid, at: now, kind: "revive", actor: "recovery", subjectKind: "thread", subject: rev64, outcome: "ok" }],
  }, now), { status: 409 })
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(saveActionsFromToken(d1, bad, { clear: true }, now), { status: 401 })
    await assert.rejects(saveActionsFromToken(d1, bad, { epoch: true }, now), { status: 401 })
    await assert.rejects(saveActionsFromToken(d1, bad, {
      epoch: 1, actions: [{ id: uuid, at: now, kind: "revive", actor: "recovery", subjectKind: "thread", subject: rev64, outcome: "ok" }],
    }, now), { status: 401 })
    assert.equal(changes() - before, 0)
  }

  // 3. saveWorkflowsFromToken & saveLimitationsFromToken & deviceLimitations: 1 D1 trip, 403 on skillsOnly with 0 writes, 401 with 0 writes
  reset()
  assert.deepEqual(await saveWorkflowsFromToken(d1, auth1, { day, updatedAt: now, workflows: { version: 1, rows: [] } }, now), { stored: true })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await saveLimitationsFromToken(d1, auth1, { day, updatedAt: now, limitations: { version: 1, rows: [] } }, now), { stored: true })
  assert.equal(rpcs(), 1)
  reset()
  assert.equal((await deviceLimitations(d1, auth1, { days: 7 }, now)).machines.length, 4)
  assert.equal(rpcs(), 1)
  {
    const before = changes()
    await assert.rejects(saveWorkflowsFromToken(d1, authSkills, { day, updatedAt: now + 1000, workflows: { version: 1, rows: [] } }, now + 1000), { status: 403 })
    await assert.rejects(saveLimitationsFromToken(d1, authSkills, { day, updatedAt: now + 1000, limitations: { version: 1, rows: [] } }, now + 1000), { status: 403 })
    await assert.rejects(deviceLimitations(d1, authSkills, { days: 7 }, now), { status: 403 })
    assert.equal(changes() - before, 0)
  }
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(saveWorkflowsFromToken(d1, bad, { day, updatedAt: now + 2000, workflows: { version: 1, rows: [] } }, now + 2000), { status: 401 })
    await assert.rejects(saveLimitationsFromToken(d1, bad, { day, updatedAt: now + 2000, limitations: { version: 1, rows: [] } }, now + 2000), { status: 401 })
    await assert.rejects(deviceLimitations(d1, bad, { days: 7 }, now), { status: 401 })
    assert.equal(changes() - before, 0)
  }

  // 4. saveJobsFromToken (epoch, report, clear): 1 D1 trip each, 409 on stale epoch, 401 with 0 writes
  reset()
  assert.deepEqual(await saveJobsFromToken(d1, auth1, { epoch: true }, now), { epoch: 0 })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await saveJobsFromToken(d1, auth1, { epoch: 0, report: jobReport }, now), { ok: true })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await saveJobsFromToken(d1, auth1, { clear: true }, now), { ok: true })
  assert.equal(rpcs(), 1)
  await assert.rejects(saveJobsFromToken(d1, auth1, { epoch: 0, report: jobReport }, now), { status: 409 })
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(saveJobsFromToken(d1, bad, { epoch: true }, now), { status: 401 })
    await assert.rejects(saveJobsFromToken(d1, bad, { epoch: 1, report: jobReport }, now), { status: 401 })
    await assert.rejects(saveJobsFromToken(d1, bad, { clear: true }, now), { status: 401 })
    assert.equal(changes() - before, 0)
  }

  // 5. claimDeliveriesFromToken & reportDeliveryFromToken: 1 D1 trip on empty claim & report, partial index preserved, 409/401 with 0 writes
  sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, payload) VALUES (?,?,?,?,?,?)")
    .run("wd_inline1", wh.id, now - 1000, "accepted", "queued", "{}")
  reset()
  assert.deepEqual(await claimDeliveriesFromToken(d1, auth1, { t3: false, claude: false, codex: true }, now, 2), { deliveries: [] })
  assert.equal(rpcs(), 1)
  for (const q of queries.filter(q => q.sql.includes('"webhook_deliveries"') && q.sql.startsWith("update"))) {
    const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params as (string | number | null)[]) as { detail: string }[]).map(r => r.detail).join("; ")
    assert.match(plan, /webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, q.sql)
  }
  const claimed = await claimDeliveriesFromToken(d1, auth1, { t3: true, claude: true, codex: true }, now, 2)
  assert.equal(claimed.deliveries.length, 1)
  assert.equal(claimed.deliveries[0]!.id, "wd_inline1")
  reset()
  assert.deepEqual(await reportDeliveryFromToken(d1, auth1, { action: "report", id: "wd_inline1", status: "started", runner: "t3" }, now), { recorded: true })
  assert.equal(rpcs(), 1)
  assert.deepEqual(await reportDeliveryFromToken(d1, auth2, { action: "report", id: "wd_inline1", status: "finished", runner: "t3" }, now), { recorded: false })
  {
    const before = changes()
    await assert.rejects(claimDeliveriesFromToken(d1, authSkills, { t3: true, claude: true, codex: true }, now, 2), { status: 409 })
    assert.equal(changes() - before, 0)
  }
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(claimDeliveriesFromToken(d1, bad, { t3: true, claude: true, codex: true }, now, 2), { status: 401 })
    await assert.rejects(reportDeliveryFromToken(d1, bad, { action: "report", id: "wd_inline1", status: "finished", runner: "t3" }, now), { status: 401 })
    assert.equal(changes() - before, 0)
  }

  // 6. reportTailscaleFromToken: 1 D1 trip, exact shared flag, 401 with 0 writes
  reset()
  assert.deepEqual(await reportTailscaleFromToken(d1, auth1, { discoveryId: "ts_disc1", peers: [{ id: "0".repeat(32), name: "box", online: true }] }, now), { shared: true })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await reportTailscaleFromToken(d1, auth1, { discoveryId: "ts_stale", peers: null }, now), { shared: false })
  assert.equal(rpcs(), 1)
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(reportTailscaleFromToken(d1, bad, { discoveryId: "ts_disc1", peers: null }, now), { status: 401 })
    assert.equal(changes() - before, 0)
  }

  // 7. cuaMachinesFromToken: 1 D1 trip (single query), skillsOnly -> [], 401 on bad tokens
  reset()
  const cua = await cuaMachinesFromToken(d1, auth1, now)
  assert.equal(rpcs(), 1)
  assert.equal(cua.length, 1)
  assert.equal(cua[0]!.id, m2.machineId)
  reset()
  assert.deepEqual(await cuaMachinesFromToken(d1, authSkills, now), [])
  assert.equal(rpcs(), 1)
  for (const bad of badAuths) {
    await assert.rejects(cuaMachinesFromToken(d1, bad, now), { status: 401 })
  }

  // 8. issueBundleTicketFromToken & verifyBundlePeerFromToken: 1 D1 trip each, 404/403/401 parity
  reset()
  const ticket = await issueBundleTicketFromToken(d1, auth1, { source: m2.machineId, revision: rev64 }, "test-secret")
  assert.equal(rpcs(), 1)
  assert.equal(ticket.machineId, m1.machineId)
  reset()
  assert.deepEqual(await verifyBundlePeerFromToken(d1, auth2, ticket, "test-secret"), { machineId: m1.machineId, source: m2.machineId })
  assert.equal(rpcs(), 1)
  await assert.rejects(issueBundleTicketFromToken(d1, auth1, { source: m1.machineId, revision: rev64 }, "test-secret"), { status: 404 })
  await assert.rejects(issueBundleTicketFromToken(d1, auth1, { source: "mc_missing", revision: rev64 }, "test-secret"), { status: 404 })
  await assert.rejects(verifyBundlePeerFromToken(d1, auth2, ticket, "wrong-secret"), { status: 403 })
  for (const bad of badAuths) {
    await assert.rejects(issueBundleTicketFromToken(d1, bad, { source: m2.machineId, revision: rev64 }, "test-secret"), { status: 401 })
    await assert.rejects(verifyBundlePeerFromToken(d1, bad, ticket, "test-secret"), { status: 401 })
  }

  // 9. Invalid uploads never mask a revoked pairing (401) or skills-only restriction (403)
  const staleDay = "2020-01-01"
  const staleAction = [{ id: uuid, at: now - 31 * 86_400_000, kind: "revive" as const, actor: "recovery" as const, subjectKind: "thread" as const, subject: rev64, outcome: "ok" as const }]
  const staleJobReport = { ...jobReport, reportedAt: now - 5 * 60_000 }
  for (const bad of badAuths) {
    await assert.rejects(saveUsageFromToken(d1, bad, { day: staleDay, updatedAt: now, rows: [] }, now), { status: 401 })
    await assert.rejects(saveWorkflowsFromToken(d1, bad, { day: staleDay, updatedAt: now, workflows: { version: 1, rows: [] } }, now), { status: 401 })
    await assert.rejects(saveLimitationsFromToken(d1, bad, { day: staleDay, updatedAt: now, limitations: { version: 1, rows: [] } }, now), { status: 401 })
    await assert.rejects(saveActionsFromToken(d1, bad, { epoch: 1, actions: staleAction }, now), { status: 401 })
    await assert.rejects(saveJobsFromToken(d1, bad, { epoch: 1, report: staleJobReport }, now), { status: 401 })
    await assert.rejects(validateForDevice(d1, bad, () => { throw new HTTPError({ status: 400, message: "Bad body" }) }), { status: 401 })
    await assert.rejects(validateForDevice(d1, bad, () => { throw new HTTPError({ status: 413, message: "Too large" }) }, { fullAccess: true }), { status: 401 })
  }
  await assert.rejects(saveWorkflowsFromToken(d1, authSkills, { day: staleDay, updatedAt: now, workflows: { version: 1, rows: [] } }, now), { status: 403 })
  await assert.rejects(saveLimitationsFromToken(d1, authSkills, { day: staleDay, updatedAt: now, limitations: { version: 1, rows: [] } }, now), { status: 403 })
  await assert.rejects(validateForDevice(d1, authSkills, () => { throw new HTTPError({ status: 400, message: "Bad body" }) }, { fullAccess: true }), { status: 403 })
  await assert.rejects(validateForDevice(d1, authSkills, () => { throw new HTTPError({ status: 413, message: "Too large" }) }, { fullAccess: true }), { status: 403 })

  // Valid tokens still get 422/400/413 on invalid inputs, and valid validation costs 0 D1 trips
  await assert.rejects(saveUsageFromToken(d1, auth1, { day: staleDay, updatedAt: now, rows: [] }, now), { status: 422 })
  await assert.rejects(saveWorkflowsFromToken(d1, auth1, { day: staleDay, updatedAt: now, workflows: { version: 1, rows: [] } }, now), { status: 422 })
  await assert.rejects(saveLimitationsFromToken(d1, auth1, { day: staleDay, updatedAt: now, limitations: { version: 1, rows: [] } }, now), { status: 422 })
  await assert.rejects(saveActionsFromToken(d1, auth1, { epoch: 1, actions: staleAction }, now), { status: 422 })
  await assert.rejects(saveJobsFromToken(d1, auth1, { epoch: 1, report: staleJobReport }, now), { status: 422 })
  await assert.rejects(validateForDevice(d1, auth1, () => { throw new HTTPError({ status: 400, message: "Bad body" }) }), { status: 400 })
  await assert.rejects(validateForDevice(d1, auth1, () => { throw new HTTPError({ status: 413, message: "Too large" }) }, { fullAccess: true }), { status: 413 })
  reset()
  assert.equal(await validateForDevice(d1, auth1, () => "ok", { fullAccess: true }), "ok")
  assert.equal(rpcs(), 0)

  // 10. deviceSyncFromToken & deviceQuotaFromToken on real drizzleD1: 1 D1 trip each, 0 writes on 401/403
  await setPrimary(authDb, "owner", ws.id, m1.machineId, null)
  reset()
  const syncedD1 = await deviceSyncFromToken(d1, auth1, {
    since: 1, applied: 1, claudeFallback: true, cua: true, modelSettings: true, accountSelection: true,
  })
  assert.deepEqual(syncedD1, {
    revision: 1, items: null, cua: true, discoveryId: "ts_disc1", modelRules: {}, claudeFallback: null, accountSelection: {},
  })
  assert.equal(rpcs(), 1)
  const tpAcc = {
    id: "0".repeat(32), name: "Codex", provider: "codex" as const, state: "ready" as const,
    eligible: true, credits: 1, checkedAt: now, session: null, week: null, models: [], plan: null, activity: [],
  }
  await deviceQuotaFromToken(d1, auth1, "owner", { action: "report", snapshot: crypto.randomUUID(), accounts: [tpAcc] })
  reset()
  assert.deepEqual(await deviceQuotaFromToken(d1, auth1, "owner", { action: "report", snapshot: crypto.randomUUID(), accounts: [tpAcc] }), { stored: true, claudeFallback: null })
  assert.equal(rpcs(), 1)
  for (const bad of badAuths) {
    const before = changes()
    await assert.rejects(deviceSyncFromToken(d1, bad, { since: 0, applied: 0 }), { status: 401 })
    await assert.rejects(deviceQuotaFromToken(d1, bad, "owner", { invalid: true }), { status: 401 })
    assert.equal(changes() - before, 0)
  }
})

test("serveCatalog uses 1 D1 query on conditional miss and transfers 0 archive/release bytes on 304 across edge cases", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const runLogged = () => {
    const entry = logged[0]!
    const params = entry.params.map(p => typeof p === "string" || typeof p === "number" ? p : null)
    return sqlite.prepare(entry.sql).get(...params)
  }

  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Catalog")
  const library = await skillLibrary(db, "owner", ws.id, { email: "owner@example.org", emailVerified: true })

  // Large multi-file skill (~200 KB incompressible archive payload) + single-file skill + legacy row
  let seed = 0x12345678
  const bigChunk = Array.from({ length: 260_000 }, () => {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return String.fromCharCode(33 + ((seed >>> 0) % 90))
  }).join("")
  const multi = await library.run({
    action: "publish",
    name: "big-skill",
    body: "---\nname: big-skill\ndescription: Large skill\n---\nBody",
    files: { "nested/a.md": "Nested file", "data.txt": bigChunk },
  })
  await library.run({ action: "visibility", itemId: multi.itemId, version: 1, public: true })

  const single = await library.run({
    action: "publish",
    name: "single-skill",
    body: "---\nname: single-skill\ndescription: Single file\n---\nOnly SKILL.md",
    files: {},
  })
  await library.run({ action: "visibility", itemId: single.itemId, version: 1, public: true })

  const legacy = await library.run({
    action: "publish",
    name: "legacy-skill",
    body: "---\nname: legacy-skill\ndescription: Legacy\n---\nLegacy body",
    files: { "ref.md": "Ref" },
  })
  await db.insert(publicSkills).values({ itemId: legacy.itemId, name: "legacy-skill", version: 1 })

  const catalogReq = (path: string, ifNoneMatch?: string, method = "GET") =>
    serveCatalog(db, new Request("https://example.test/.well-known/" + path, {
      method,
      headers: ifNoneMatch !== undefined ? { "if-none-match": ifNoneMatch } : undefined,
    }))

  // Warm baseline ETags
  const bigArch = (await catalogReq("agent-skills/big-skill.tar.gz"))!
  assert.equal(bigArch.status, 200)
  const bigEtag = bigArch.headers.get("etag")!
  const bigArchBytes = (await bigArch.arrayBuffer()).byteLength
  assert.ok(bigArchBytes > 200_000, `expected >200 KB archive, got ${bigArchBytes} bytes`)

  const singleArch = (await catalogReq("agent-skills/single-skill.tar.gz"))!
  assert.equal(singleArch.status, 200)
  const singleEtag = singleArch.headers.get("etag")!

  const legacyArch = (await catalogReq("agent-skills/legacy-skill.tar.gz"))!
  assert.equal(legacyArch.status, 200)
  const legacyEtag = legacyArch.headers.get("etag")!

  // 1. 304 hits (exact, weak W/, comma-separated list, wildcard *, HEAD): 1 query, 0 archive/release bytes!
  for (const [label, header, method] of [
    ["exact", bigEtag, "GET"],
    ["weak", `W/${bigEtag}`, "GET"],
    ["comma list", `"sha256:stale", W/${bigEtag}, "other"`, "GET"],
    ["wildcard *", "*", "GET"],
    ["HEAD exact", bigEtag, "HEAD"],
  ] as const) {
    logged.length = 0
    const res = (await catalogReq("agent-skills/big-skill.tar.gz", header, method))!
    assert.equal(res.status, 304, `${label} archive should 304`)
    assert.equal(res.headers.get("etag"), bigEtag)
    assert.equal(logged.length, 1, `${label} archive 304 should take 1 query`)
    const row = runLogged()
    assert.equal(row?.archive, null, `${label} archive 304 must return NULL archive (0 bytes)`)
    assert.equal(row?.body, null, `${label} archive 304 must not join release`)
  }

  // 2. Conditional GET misses (stale, weak stale, multi-tag miss, unquoted): 1 query (down from 2!)
  for (const [label, header] of [
    ["stale", '"sha256:0000"'],
    ["weak stale", 'W/"sha256:0000"'],
    ["multi miss", '"sha256:1111", W/"sha256:2222"'],
    ["unquoted", "sha256:0000"],
  ] as const) {
    logged.length = 0
    const res = (await catalogReq("agent-skills/big-skill.tar.gz", header))!
    assert.equal(res.status, 200, `${label} archive miss should return 200`)
    assert.equal(res.headers.get("etag"), bigEtag)
    assert.equal((await res.arrayBuffer()).byteLength, bigArchBytes)
    assert.equal(logged.length, 1, `${label} archive miss should take 1 query`)
  }

  // 3. Single-file skill archive: 304 hit (1 query, 0 release bytes) & conditional miss (1 query)
  logged.length = 0
  assert.equal((await catalogReq("agent-skills/single-skill.tar.gz", singleEtag))!.status, 304)
  assert.equal(logged.length, 1)
  assert.equal(runLogged()?.body, null)

  logged.length = 0
  const singleMiss = (await catalogReq("agent-skills/single-skill.tar.gz", '"sha256:stale"'))!
  assert.equal(singleMiss.status, 200)
  assert.equal(singleMiss.headers.get("etag"), singleEtag)
  assert.equal(logged.length, 1)

  // 4. File routes (SKILL.md & nested/a.md): 304 hit (0 release bytes), conditional miss (1 query), 404 (0 release bytes)
  for (const path of ["agent-skills/big-skill/SKILL.md", "skills/big-skill/nested/a.md"]) {
    logged.length = 0
    const hit = (await catalogReq(path, `"stale", W/${bigEtag}`))!
    assert.equal(hit.status, 304)
    assert.equal(logged.length, 1)
    assert.equal(runLogged()?.body, null)

    logged.length = 0
    const miss = (await catalogReq(path, '"sha256:stale"'))!
    assert.equal(miss.status, 200)
    assert.equal(miss.headers.get("etag"), bigEtag)
    assert.equal(logged.length, 1)
  }
  assert.equal(await (await catalogReq("skills/big-skill/nested/a.md", '"sha256:stale"'))!.text(), "Nested file")

  // Wildcard * and matching ETag on missing file or missing skill STILL return 404 in 1 query with 0 release bytes
  for (const [path, header] of [
    ["skills/big-skill/missing.md", "*"],
    ["skills/big-skill/missing.md", bigEtag],
    ["agent-skills/missing-skill.tar.gz", "*"],
    ["skills/missing-skill/SKILL.md", "*"],
  ] as const) {
    logged.length = 0
    const res = (await catalogReq(path, header))!
    assert.equal(res.status, 404, `${path} with ${header} must 404`)
    assert.equal(logged.length, 1)
    const row = runLogged()
    assert.equal(row?.body ?? null, null)
  }

  // 5. Legacy row (discovery: null): conditional hit (304) and miss (200) both take 1 query
  logged.length = 0
  assert.equal((await catalogReq("agent-skills/legacy-skill.tar.gz", legacyEtag))!.status, 304)
  assert.equal(logged.length, 1)
  logged.length = 0
  const legacyMiss = (await catalogReq("agent-skills/legacy-skill.tar.gz", '"sha256:stale"'))!
  assert.equal(legacyMiss.status, 200)
  assert.equal(legacyMiss.headers.get("etag"), legacyEtag)
  assert.equal(logged.length, 1)
  logged.length = 0
  assert.equal((await catalogReq("skills/legacy-skill/ref.md", '"sha256:stale"'))!.status, 200)
  assert.equal(logged.length, 1)
  logged.length = 0
  assert.equal((await catalogReq("skills/legacy-skill/missing.md", "*"))!.status, 404)
  assert.equal(logged.length, 1)
})

test("search_skills built-in match uses 1 workspace item query and MCP text/setting edits drop redundant D1 trips", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const { d1Like, batchSizes } = trackedBatches(db)
  const reset = () => { logged.length = 0; batchSizes.length = 0 }
  const rpcs = () => logged.length - batchSizes.reduce((sum, size) => sum + size, 0) + batchSizes.length

  const ws = await createWorkspace(d1Like, "owner", "Personal")
  const readOnlyWs = await createWorkspace(d1Like, "owner", "ReadOnly")
  const strangerWs = await createWorkspace(d1Like, "other", "Other")
  await setAgentAccess(d1Like, "owner", ws.id, "publish")
  await setAgentAccess(d1Like, "owner", readOnlyWs.id, "read")
  const primary = await pairComputer(d1Like, "owner", ws.id, "Laptop")

  const note = await saveItem(d1Like, "owner", ws.id, { kind: "instruction", name: "fleet.md", body: "Initial rule." })
  const settings = await saveItem(d1Like, "owner", ws.id, {
    kind: "script",
    name: "agent-settings.json",
    body: JSON.stringify({ laptop: { codex: { model_auto_compact_token_limit: 200000 } } }, null, 2) + "\n",
    source: "manual",
  })
  const conn = await saveItem(d1Like, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  await saveInventory(d1Like, "owner", ws.id, {
    profile: "Personal", version: 0,
    apps: [{ slug: "docs", name: "Docs", connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  const prefBody = readPreference([{ status: "direct", name: "Docs" }], "Personal", primary.machineId)!
  const pref = await saveItem(d1Like, "owner", ws.id, {
    kind: "instruction", name: readPreferenceName, body: prefBody, profile: "Personal", machineId: primary.machineId,
  })

  const builtIn: BuiltInSkill = {
    id: "it_designsheet",
    name: "design-sheet",
    body: "---\nname: design-sheet\ndescription: Draw a design system as one page\n---\nInstructions",
    files: {},
  }
  const handler = defineHandler(agentMcp(d1Like, {
    user: { id: "owner", email: "owner@example.org", emailVerified: true },
    scopes: [], clientId: "test", clientName: "test",
  }, "", [builtIn]))
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await handler.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }))
    assert.equal(res.status, 200)
    const json: unknown = await res.json()
    assert.ok(json && typeof json === "object" && "result" in json)
    const result = json.result
    assert.ok(result && typeof result === "object" && "content" in result && Array.isArray(result.content))
    const text = String(result.content[0]?.text ?? "")
    const isError = "isError" in result && result.isError === true
    return { isError, text }
  }

  // 1. search_skills matching built-in: 1 workspace item query (down from 2!)
  reset()
  const searchRes = await callTool("search_skills", { id: ws.id, query: "design" })
  assert.equal(searchRes.isError, false)
  const found: unknown = JSON.parse(searchRes.text)
  assert.ok(Array.isArray(found) && found.length === 1 && found[0]?.name === "design-sheet" && found[0]?.builtIn === true)
  const itemQueries = logged.filter(q => q.sql.includes('from "items"'))
  assert.equal(itemQueries.length, 1)

  // Shadowing built-in when workspace owns same name with non-matching description: STILL 1 item query & empty result
  const ownDesign = await saveItem(d1Like, "owner", ws.id, {
    kind: "skill", name: "design-sheet", body: "---\nname: design-sheet\ndescription: Custom tokens\n---\nUse them",
  })
  reset()
  const shadowed = await callTool("search_skills", { id: ws.id, query: "one page" })
  assert.equal(shadowed.isError, false)
  assert.deepEqual(JSON.parse(shadowed.text), [])
  assert.equal(logged.filter(q => q.sql.includes('from "items"')).length, 1)
  assert.ok(ownDesign.id)

  // 2. get_agent_settings keeps exact shape (no source field leaked)
  const readSettings = await callTool("get_agent_settings", { id: ws.id })
  assert.equal(readSettings.isError, false)
  const settingsObj: unknown = JSON.parse(readSettings.text)
  assert.ok(settingsObj && typeof settingsObj === "object")
  assert.deepEqual(Object.keys(settingsObj).sort(), ["body", "id", "name", "version"])

  // 3. set_agent_setting: 1 items SELECT, 0 ownWorkspace queries (4 RPCs total, down from 6)
  reset()
  const setRes = await callTool("set_agent_setting", {
    id: ws.id, profile: "laptop", agent: "codex", key: "model_auto_compact_token_limit", value: 120000,
  })
  assert.equal(setRes.isError, false)
  assert.equal(JSON.parse(setRes.text).version, 2)
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)
  assert.equal(logged.filter(q => q.sql.includes('from "workspaces"')).length, 1) // only MCP initial workspaces()
  assert.equal(rpcs(), 4)
  // Source is preserved on the saved settings script
  assert.equal((await getItem(d1Like, "owner", ws.id, settings.id))?.source, "manual")

  // 4. set_history_retention: 1 items SELECT, 0 ownWorkspace queries (4 RPCs total, down from 6)
  reset()
  const retRes = await callTool("set_history_retention", { id: ws.id, days: 365, confirm: true })
  assert.equal(retRes.isError, false)
  assert.equal(JSON.parse(retRes.text).version, 3)
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)
  assert.equal(logged.filter(q => q.sql.includes('from "workspaces"')).length, 1)
  assert.equal(rpcs(), 4)

  // 5. update_instruction: 1 items SELECT, 0 ownWorkspace queries (4 RPCs total, down from 5)
  reset()
  const instRes = await callTool("update_instruction", { id: ws.id, itemId: note.id, version: 1, body: "Updated rule." })
  assert.equal(instRes.isError, false)
  assert.equal(JSON.parse(instRes.text).version, 2)
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)
  assert.equal(logged.filter(q => q.sql.includes('from "workspaces"')).length, 1)
  assert.equal(rpcs(), 4)

  // 6. Bad conditions preserved: read-only 403, stranger/missing 404, managed readPreference 409
  const roEdit = await callTool("update_instruction", { id: readOnlyWs.id, itemId: note.id, version: 2, body: "Nope" })
  assert.equal(roEdit.isError, true)
  assert.match(roEdit.text, /Read and publish/)
  const strangerEdit = await callTool("set_agent_setting", {
    id: strangerWs.id, profile: "laptop", agent: "codex", key: "model_auto_compact_token_limit", value: 120000,
  })
  assert.equal(strangerEdit.isError, true)
  assert.match(strangerEdit.text, /No profile/)
  const prefEdit = await callTool("update_instruction", { id: ws.id, itemId: pref.id, version: pref.version, body: "Tampered" })
  assert.equal(prefEdit.isError, true)
  assert.match(prefEdit.text, /Refresh the verified reads/)

  // Direct agentLibrary without preloaded workspaces also avoids redundant ownWorkspace + item re-select
  const directLib = agentLibrary(d1Like, "owner")
  reset()
  const directSaved = await directLib.setSetting(ws.id, { profile: "laptop", agent: "codex", key: "model_auto_compact_token_limit", value: 150000 })
  assert.equal(directSaved.version, 4)
  assert.equal(logged.filter(q => q.sql.includes('from "workspaces"')).length, 1)
  assert.equal(logged.filter(q => q.sql.startsWith("select ") && q.sql.includes('from "items"')).length, 1)
})

test("claudeFallback and proxyEndpoint reads take 1 D1 query with PK seeks and exact 404/403/409/default semantics", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const explain = (query: string, params: unknown[]) => {
    const bound = params.map(p => typeof p === "string" || typeof p === "number" ? p : null)
    return sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...bound).map(row => String(row.detail ?? "")).join(" | ")
  }

  const ws = await createWorkspace(db, "owner", "Personal")
  const primary = await pairComputer(db, "owner", ws.id, "Server")

  // 1. Empty fleet / no primary: 1 query each, exact defaults
  logged.length = 0
  assert.deepEqual(await claudeFallback(db, "owner", ws.id, "owner"), {
    machineId: null, revision: 0, rule: null, allowDeviceEdits: false,
  })
  assert.equal(logged.length, 1)
  assert.doesNotMatch(explain(logged[0]!.sql, logged[0]!.params), /\bSCAN /)

  logged.length = 0
  assert.deepEqual(await proxyEndpoint(db, "owner", ws.id, "owner"), { machineId: null, endpoint: null })
  assert.equal(logged.length, 1)
  assert.doesNotMatch(explain(logged[0]!.sql, logged[0]!.params), /\bSCAN /)

  // 2. Primary configured with values: 1 query each
  await setPrimary(db, "owner", ws.id, primary.machineId, null)
  const rule = { appliesTo: "sdk" as const, remainingPercent: 10 }
  await claudeFallback(db, "owner", ws.id, "owner", { machineId: primary.machineId, revision: 0, rule, allowDeviceEdits: true })
  await proxyEndpoint(db, "owner", ws.id, "owner", { machineId: primary.machineId, endpoint: { hostname: "models.example.org", address: "203.0.113.4" } })

  logged.length = 0
  assert.deepEqual(await claudeFallback(db, "owner", ws.id, "owner"), {
    machineId: primary.machineId, revision: 1, rule, allowDeviceEdits: true,
  })
  assert.equal(logged.length, 1)

  logged.length = 0
  const ep = await proxyEndpoint(db, "owner", ws.id, "owner")
  assert.equal(ep.machineId, primary.machineId)
  assert.equal(ep.endpoint?.gateway, "https://models.example.org")
  assert.equal(logged.length, 1)

  // 3. Unowned/missing workspace -> 404 (even if Teleproxy disabled!) and disabled Teleproxy -> 403, all in 1 query
  for (const [fn, label] of [
    [() => claudeFallback(db, "other", ws.id, "other"), "claudeFallback stranger"],
    [() => claudeFallback(db, "other", ws.id, ""), "claudeFallback stranger+disabled"],
    [() => claudeFallback(db, "owner", "ws_missing", "owner"), "claudeFallback missing"],
    [() => proxyEndpoint(db, "other", ws.id, "other"), "proxyEndpoint stranger"],
    [() => proxyEndpoint(db, "other", ws.id, ""), "proxyEndpoint stranger+disabled"],
    [() => proxyEndpoint(db, "owner", "ws_missing", "owner"), "proxyEndpoint missing"],
  ] as const) {
    logged.length = 0
    await assert.rejects(fn(), { status: 404 }, label)
    assert.equal(logged.length, 1, `${label} should take 1 query`)
  }
  for (const [fn, label] of [
    [() => claudeFallback(db, "owner", ws.id, ""), "claudeFallback disabled"],
    [() => proxyEndpoint(db, "owner", ws.id, ""), "proxyEndpoint disabled"],
  ] as const) {
    logged.length = 0
    await assert.rejects(fn(), { status: 403 }, label)
    assert.equal(logged.length, 1, `${label} should take 1 query`)
  }

  // 4. skillsOnly primary: claudeFallback rejects with 409 in 1 query; proxyEndpoint still returns endpoint in 1 query
  await restrictToSkillsFromToken(db, byId(primary.machineId))
  logged.length = 0
  await assert.rejects(claudeFallback(db, "owner", ws.id, "owner"), { status: 409 })
  assert.equal(logged.length, 1)
  logged.length = 0
  assert.equal((await proxyEndpoint(db, "owner", ws.id, "owner")).machineId, primary.machineId)
  assert.equal(logged.length, 1)
})

test("delta workspace polls and held device syncs seek items_workspace_revision_idx and cover targets without table scans", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const explain = (query: string, params: unknown[]) =>
    (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...params as (string | number | null)[]) as { detail: string }[]).map(r => r.detail).join(" | ")

  const ws = await createWorkspace(db, "owner", "DeltaIdx")
  const laptop = await pairComputer(db, "owner", ws.id, "Laptop")
  const skillsOnly = await pairComputer(db, "owner", ws.id, "SkillsOnly", true)
  const skills = []
  for (let i = 0; i < 40; i++) {
    skills.push(await saveItem(db, "owner", ws.id, { kind: "skill", name: `skill-${String(i).padStart(2, "0")}`, body: "x".repeat(4_000) }))
  }
  await saveItem(db, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  const before = await getWorkspaceWithInventory(db, "owner", ws.id)
  const heldRev = before.revision
  await saveItem(db, "owner", ws.id, { ...skills[5]!, body: "edited" })

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") sqlite.exec("ANALYZE")

    // Dashboard delta poll: changed items seek items_workspace_revision_idx; target metadata uses covering items_workspace_targets_idx.
    logged.length = 0
    const delta = await getWorkspaceWithInventory(db, "owner", ws.id, null, String(heldRev))
    assert.equal(delta.delta?.items.length, 1)
    assert.equal(delta.delta?.count, 41)
    const itemQueries = logged.filter(q => q.sql.includes('from "items"'))
    assert.equal(itemQueries.length, 2, `${phase}: expected changed + covering target queries`)
    const plans = itemQueries.map(q => explain(q.sql, q.params))
    assert.ok(plans.some(p => /USING INDEX items_workspace_revision_idx \(workspace_id=\? AND revision>\?\)/.test(p)), `${phase} delta changed: ${plans.join(" || ")}`)
    assert.ok(plans.some(p => /USING COVERING INDEX items_workspace_targets_idx \(workspace_id=\?\)/.test(p)), `${phase} delta targets: ${plans.join(" || ")}`)
    assert.ok(plans.every(p => !p.includes("SCAN items")), `${phase} unexpected SCAN: ${plans.join(" || ")}`)

    // Idle polls return zero rows even if SQLite walks every target. The
    // NULL key jump must bypass the entire covering index loop.
    const targets = itemQueries[plans.findIndex(p => p.includes("items_workspace_targets_idx"))]!
    const ops = sqlite.prepare(`EXPLAIN ${targets.sql}`).all(...targets.params as (string | number)[]) as { addr: number; opcode: string; p1: number; p2: number; p3: number }[]
    const root = sqlite.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'items_workspace_targets_idx'").get()!
    const cursor = ops.find(op => op.opcode === "OpenRead" && op.p2 === root.rootpage)!.p1
    const seek = ops.find(op => op.opcode === "SeekGE" && op.p1 === cursor)!
    const next = ops.find(op => op.opcode === "Next" && op.p1 === cursor)!
    assert.ok(ops.some(op => op.opcode === "IsNull" && op.p1 === seek.p3 && op.addr < seek.addr && op.p2 > next.addr), `${phase}: idle poll must skip target seek and iteration`)

    // Device sync held poll (full machine): seeks revision index + covering targets index + name index for read-preference, no connections scan.
    logged.length = 0
    const synced = await deviceSyncFromToken(db, `Bearer ${laptop.token}`, {
      applied: heldRev, since: heldRev, holdsItems: true, skillFiles: true, skillTargets: true, connectionTargets: true,
    })
    assert.equal(synced.items?.length, 41)
    assert.equal(synced.items?.filter(i => !("held" in i)).length, 1)
    const syncItemQueries = logged.filter(q => q.sql.includes('from "items"'))
    assert.equal(syncItemQueries.length, 3, `${phase}: expected changed + covering meta + pref lookup`)
    const syncPlans = syncItemQueries.map(q => explain(q.sql, q.params))
    assert.ok(syncPlans.some(p => /USING INDEX items_workspace_revision_idx \(workspace_id=\? AND revision>\?\)/.test(p)), `${phase} sync changed: ${syncPlans.join(" || ")}`)
    assert.ok(syncPlans.some(p => /USING COVERING INDEX items_workspace_targets_idx \(workspace_id=\?\)/.test(p)), `${phase} sync meta: ${syncPlans.join(" || ")}`)
    assert.ok(syncPlans.some(p => /USING INDEX items_name_idx \(workspace_id=\? AND kind=\? AND name=\?\)/.test(p)), `${phase} sync pref: ${syncPlans.join(" || ")}`)

    // Device sync held poll (skillsOnly machine): 2 item queries (changed + covering meta), skips read-preference lookup.
    logged.length = 0
    const syncedSkills = await deviceSyncFromToken(db, `Bearer ${skillsOnly.token}`, {
      applied: heldRev, since: heldRev, holdsItems: true, skillFiles: true, skillTargets: true,
    })
    assert.equal(syncedSkills.items?.length, 40)
    const skillsQueries = logged.filter(q => q.sql.includes('from "items"'))
    assert.equal(skillsQueries.length, 2, `${phase}: skillsOnly should skip read-preference lookup`)
    const skillsPlans = skillsQueries.map(q => explain(q.sql, q.params))
    assert.ok(skillsPlans.some(p => /USING INDEX items_workspace_revision_idx \(workspace_id=\? AND revision>\?\)/.test(p)), `${phase} skillsOnly changed: ${skillsPlans.join(" || ")}`)
    assert.ok(skillsPlans.some(p => /USING COVERING INDEX items_workspace_targets_idx \(workspace_id=\? AND kind=\?\)/.test(p)), `${phase} skillsOnly meta: ${skillsPlans.join(" || ")}`)
  }
})

test("zero-migration server wins: 1-trip sync & teleproxy quota, 304 release skip, 2-trip webhook, and skillLog deferred join", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const sqlite = sqliteClient(db)
  const { d1Like, batchSizes } = trackedBatches(db)
  const keys = testKeys(db)
  const reset = () => { logged.length = 0; batchSizes.length = 0 }
  const rpcs = () => logged.length - batchSizes.reduce((s, n) => s + n, 0) + batchSizes.length
  const totalChanges = () => {
    const row = sqlite.prepare("select total_changes() c").get()
    return typeof row?.c === "number" ? row.c : 0
  }
  const explain = (sql: string, params: unknown[]) => {
    const bound = params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p)))
    return sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound).map(r => String(r.detail)).join(" | ")
  }

  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "PerfWins")
  const primary = await pairComputer(db, "owner", ws.id, "Primary")
  const secondary = await pairComputer(db, "owner", ws.id, "Secondary")
  const revoked = await pairComputer(db, "owner", ws.id, "Revoked")
  await removeMachine(db, "owner", ws.id, revoked.machineId)
  await setPrimary(db, "owner", ws.id, primary.machineId, null)
  await updateMachine(db, "owner", ws.id, primary.machineId, { cua: { preference: "preferred", instructions: "ok" } })

  const primaryAuth = `Bearer ${primary.token}`
  const secondaryAuth = `Bearer ${secondary.token}`
  const revokedAuth = `Bearer ${revoked.token}`

  // 1. deviceSyncFromToken: 1 D1 trip on steady-state since === revision (even with claudeFallback + cua)
  reset()
  const syncRes = await deviceSyncFromToken(d1Like, primaryAuth, {
    since: 0, applied: 0, claudeFallback: true, cua: true, modelSettings: true, accountSelection: true,
  })
  assert.deepEqual(syncRes, { revision: 0, items: null, cua: true, modelRules: {}, claudeFallback: null, accountSelection: {} })
  assert.equal(rpcs(), 1)
  assert.deepEqual(batchSizes, [2])

  // Revoked token on deviceSyncFromToken: 401 with 0 writes
  const beforeSyncRevoked = totalChanges()
  await assert.rejects(deviceSyncFromToken(d1Like, revokedAuth, { since: 0, applied: 0 }), { status: 401 })
  assert.equal(totalChanges() - beforeSyncRevoked, 0)

  // 2. deviceQuotaFromToken: 1 D1 trip on valid report, claim, finish; 401/403 never masked by invalid body & 0 writes
  const now = Date.now()
  const account = {
    id: "0".repeat(32), name: "Codex", provider: "codex" as const, state: "ready" as const,
    eligible: true, credits: 1, checkedAt: now, session: null, week: null, models: [], plan: null, activity: [],
  }
  const snapInit = crypto.randomUUID()
  const snap1 = crypto.randomUUID()
  const snap2 = crypto.randomUUID()
  await deviceQuotaFromToken(d1Like, primaryAuth, "owner", { action: "report", snapshot: snapInit, accounts: [account] })
  reset()
  const steadyQuota = await deviceQuotaFromToken(d1Like, primaryAuth, "owner", { action: "report", snapshot: snap1, accounts: [account] })
  assert.deepEqual(steadyQuota, { stored: true, claudeFallback: null })
  assert.equal(rpcs(), 1)
  assert.deepEqual(batchSizes, [2])

  // 401 on revoked token even with invalid body, 0 writes
  const beforeQuotaErr = totalChanges()
  await assert.rejects(deviceQuotaFromToken(d1Like, revokedAuth, "owner", { action: "report", snapshot: snap2, accounts: [account] }), { status: 401 })
  await assert.rejects(deviceQuotaFromToken(d1Like, revokedAuth, "owner", { invalid: true }), { status: 401 })
  // 403 on non-primary and disabled teleproxy even with invalid body, 0 writes
  await assert.rejects(deviceQuotaFromToken(d1Like, secondaryAuth, "owner", { action: "report", snapshot: snap2, accounts: [account] }), { status: 403 })
  await assert.rejects(deviceQuotaFromToken(d1Like, secondaryAuth, "owner", { invalid: true }), { status: 403 })
  await assert.rejects(deviceQuotaFromToken(d1Like, primaryAuth, "someone-else", { action: "report", snapshot: snap2, accounts: [account] }), { status: 403 })
  await assert.rejects(deviceQuotaFromToken(d1Like, primaryAuth, "someone-else", { invalid: true }), { status: 403 })
  await assert.rejects(deviceQuotaFromToken(d1Like, primaryAuth, "", { action: "report", snapshot: snap2, accounts: [account] }), { status: 403 })
  assert.equal(totalChanges() - beforeQuotaErr, 0)
  // Valid primary with invalid body gets 400
  await assert.rejects(deviceQuotaFromToken(d1Like, primaryAuth, "owner", { invalid: true }), { status: 400 })

  // 1-trip claim and finish + 409 conflict while reset is active
  const resetReq = await queueReset(d1Like, "owner", ws.id, "owner", { snapshot: snap1, account: account.id })
  await assert.rejects(deviceQuotaFromToken(d1Like, primaryAuth, "owner", { action: "report", snapshot: snap2, accounts: [account] }), { status: 409 })
  reset()
  const claimed = await deviceQuotaFromToken(d1Like, primaryAuth, "owner", { action: "claim", snapshot: snap1 })
  assert.equal("reset" in claimed && claimed.reset?.state, "running")
  assert.equal(rpcs(), 1)
  reset()
  const finished = await deviceQuotaFromToken(d1Like, primaryAuth, "owner", { action: "finish", request: resetReq.id, report: null, outcome: "not_applied" })
  assert.equal("reset" in finished && finished.reset?.state, "not_applied")
  // 1 batch for auth+update + 1 batch for recordHistory (2 RPCs total when reset finishes)
  assert.equal(batchSizes[0], 2)

  // 3. releaseForToken & readAgentRelease: SQL returns ''/NULL on 304 hit, full payload on miss
  const lib = await skillLibrary(db, "owner", ws.id)
  const bigFiles = { "references/big.md": "Z".repeat(50_000) }
  const { itemId } = await lib.run({ action: "publish", name: "huge", body: "---\nname: huge\ndescription: Big\n---\n" + "H".repeat(50_000), files: bigFiles })
  const tok = await skillTokenRequest(db, keys, "owner", ws.id, { action: "token", itemId })
  assert.ok("token" in tok)
  const relFull = await releaseForToken(db, keys, `Bearer ${tok.token}`, itemId, 1)
  reset()
  const relHit = await releaseForToken(db, keys, `Bearer ${tok.token}`, itemId, 1, () => true, `"${relFull.digest}"`)
  assert.equal(relHit.body, "")
  assert.deepEqual(relHit.files, {})
  const hitSelect = logged[0]!
  const rawHit = sqlite.prepare(hitSelect.sql).get(...hitSelect.params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p))))
  assert.equal(rawHit?.body, "")
  assert.equal(rawHit?.files, null)

  reset()
  const relMiss = await releaseForToken(db, keys, `Bearer ${tok.token}`, itemId, 1, () => true, '"nope"')
  assert.equal(relMiss.files["references/big.md"], bigFiles["references/big.md"])
  const missSelect = logged[0]!
  const rawMiss = sqlite.prepare(missSelect.sql).get(...missSelect.params.map(p => (typeof p === "number" || typeof p === "string" || p === null ? p : String(p))))
  assert.ok(typeof rawMiss?.body === "string" && rawMiss.body.length > 50_000)
  assert.ok(typeof rawMiss?.files === "string" && rawMiss.files.length > 50_000)

  // 4. receiveWebhook: 2 D1 trips on accepted webhook (1 SELECT + 1 batch of 3), 0 COUNT(*)
  const made = await createWebhook(db, "owner", {
    id: ws.id, name: "Fast", prompt: "go", provider: "claude", model: "claude-sonnet", options: {}, project: "repo",
    filters: [], maxPerHour: 20, maxAgeSeconds: 3600,
  })
  const [, , , whId, whTok] = new URL(made.url).pathname.split("/")
  reset()
  const accepted = await receiveWebhook(d1Like, { id: whId!, token: whTok! }, new Request("https://example.org/h", { method: "POST", body: "{}" }))
  assert.equal(accepted.outcome, "accepted")
  assert.equal(rpcs(), 2)
  assert.deepEqual(batchSizes, [3])
  assert.equal(logged.some(q => /count\(\*\)/i.test(q.sql)), false)

  // 5. skillLog deferred join: bit-exact parity + covering index EQP
  const extraSkill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "extra", body: "---\nname: extra\n---\nbody" })
  const evt = JSON.stringify({ action: "skill.updated", at: now, principal: { id: "owner" }, subject: itemId, agent: { harness: "claude-code" } })
  const insAct = sqlite.prepare("INSERT INTO skill_activity (item_id, version, event) VALUES (?,?,?)")
  for (let i = 0; i < 250; i++) insAct.run(i % 2 === 0 ? itemId : extraSkill.id, (i % 10) + 1, evt)

  for (const phase of ["un-analyzed", "analyzed"] as const) {
    if (phase === "analyzed") sqlite.exec("ANALYZE")
    reset()
    const actual = await skillLog(d1Like, "owner", ws.id)
    const legacyRows = await db.select({ id: skillActivity.id, name: everyplaceItems.name, version: skillActivity.version, event: skillActivity.event })
      .from(skillActivity).innerJoin(everyplaceItems, eq(everyplaceItems.id, skillActivity.itemId))
      .where(eq(everyplaceItems.workspaceId, ws.id)).orderBy(desc(skillActivity.id)).limit(200)
    const expected = {
      events: legacyRows.map(({ event, ...row }) => ({ ...row, action: event.action, at: event.at, agent: event.agent?.harness ?? event.client ?? null })),
    }
    assert.deepEqual(actual, expected, phase)
    const logQuery = logged.find(q => q.sql.includes('"skill_activity"'))!
    const plan = explain(logQuery.sql, logQuery.params)
    assert.match(plan, /COVERING INDEX items_workspace_targets_idx/, `${phase}: ${plan}`)
    assert.match(plan, /COVERING INDEX skill_activity_item/, `${phase}: ${plan}`)
    assert.match(plan, /SEARCH skill_activity USING INTEGER PRIMARY KEY/, `${phase}: ${plan}`)
  }
})
