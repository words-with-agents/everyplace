import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { defineHandler } from "h3"
import { drizzle } from "drizzle-orm/node-sqlite"
import { doctorReport } from "../shared/doctor.ts"
import { user } from "../server/databases/default/auth.ts"
import {
  batchQueries, claimPairing, createPairing, createWorkspace, deviceSyncFromToken,
  getDoctorWorkspace, getItem, getWorkspace, getWorkspaceSummary, listConnections,
  machineFromToken, requestDoctor, saveItem, setPrimary, setSkillTarget, teleproxyServer, type Db,
} from "../server/utils/everyplace.ts"
import { answerQuestion, deviceAnswerFromToken, saveActivity } from "../server/utils/computer-activity.ts"
import { saveUsage, setAgentUsageAccess } from "../server/utils/usage.ts"
import { saveWorkflows } from "../server/utils/workflows.ts"
import { reportLimitation } from "../server/utils/limitations.ts"
import { deviceQuota, readTeleproxy } from "../server/utils/teleproxy.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp } from "../server/utils/agent-mcp.ts"
import { testDb } from "./helpers.ts"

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
    ["computer_sessions_machine_epoch_updated_idx",
      "SELECT * FROM computer_sessions JOIN loadout_machines ON loadout_machines.id = computer_sessions.machine_id WHERE loadout_machines.workspace_id = ? AND computer_sessions.epoch = loadout_machines.activity_epoch AND computer_sessions.updated_at >= ?",
      ["ws_1", 1000]],
    ["skill_grants_email_member_idx", "SELECT * FROM skill_grants WHERE email = ? AND member_id IS NULL", ["a@example.org"]],
    ["skill_grants_member_idx", "SELECT * FROM skill_grants WHERE member_id = ?", ["mb_1"]],
    ["skill_proposals_item_idx", "SELECT * FROM skill_proposals WHERE item_id = ?", ["it_1"]],
    ["skill_proposals_grant_idx", "SELECT * FROM skill_proposals WHERE grant_id = ?", ["gr_1"]],
    ["skill_tokens_workspace_idx", "SELECT * FROM skill_tokens WHERE workspace_id = ?", ["ws_1"]],
    ["skill_tokens_item_idx", "SELECT * FROM skill_tokens WHERE item_id = ?", ["it_1"]],
    ["organization_tokens_workspace_idx", "SELECT * FROM organization_tokens WHERE workspace_id = ?", ["ws_1"]],
    ["skill_exclusions_item_idx", "SELECT * FROM skill_exclusions WHERE item_id = ?", ["it_1"]],
    ["loadout_workspaces_primary_machine_idx", "SELECT id FROM loadout_workspaces WHERE primary_machine_id = ?", ["mc_1"]],
    ["direct_limitations_contributed_at_idx", "SELECT * FROM direct_limitations WHERE contributed = 1 AND at BETWEEN ? AND ?", [100, 200]],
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
  const { token, machineId } = await claimPairing(db, (await createPairing(db, "owner", ws.id)).code, "Laptop")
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

  // deviceAnswerFromToken: 1 LEFT JOIN query for auth + open question
  await saveActivity(db, machineId, {
    epoch: 0,
    sessions: [{
      id: "s1", agent: "codex", startedAt: now - 5_000, updatedAt: now, status: "waiting",
      question: { text: "Continue?", choices: ["Yes", "No"], expiresAt: now + 60_000 },
    }],
  }, now)
  await answerQuestion(db, "owner", ws.id, { machineId, id: "s1", answer: "Yes" }, now)
  reset()
  assert.deepEqual(await deviceAnswerFromToken(db, auth, "s1", now), { answer: "Yes" })
  assert.equal(queries.length, 1)
  await assert.rejects(deviceAnswerFromToken(db, "Bearer lo_unknown", "s1", now), { status: 401 })

  // teleproxyServer: 1 INNER JOIN query
  reset()
  assert.deepEqual(await teleproxyServer(db, auth, "owner"), { machineId })
  assert.equal(queries.length, 1)

  // readTeleproxy: 1 LEFT JOIN query
  await deviceQuota(db, machineId, {
    action: "report", snapshot: "snap-1",
    accounts: [{ id: "acc-1", provider: "codex", state: "ready", eligible: true, credits: true, checkedAt: now }],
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
  const { machineId } = await claimPairing(d1Like, (await createPairing(d1Like, "owner", ws.id)).code, "Laptop")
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
  await saveActivity(d1Like, machineId, {
    epoch: 0,
    sessions: [{ id: "s1", agent: "codex", startedAt: now - 1000, updatedAt: now, status: "running" }],
  }, now)
  assert.equal(batchCalls, 1)
  assert.equal(lastBatchLen, 3)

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
  const { machineId } = await claimPairing(db, (await createPairing(db, "owner", ws.id)).code, "Laptop")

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
