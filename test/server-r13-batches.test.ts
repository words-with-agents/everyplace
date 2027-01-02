import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import { defineHandler } from "h3"
import * as v from "valibot"
import { apikey, user } from "../server/databases/default/auth.ts"
import { everyplaceMachines, skillExclusions, teleproxyActions, teleproxyReaders, webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import { history } from "../server/databases/default/history.ts"
import { saveActionsFromToken } from "../server/utils/actions.ts"
import { setAgentAccess } from "../server/utils/agent-library.ts"
import { agentMcp } from "../server/utils/agent-mcp.ts"
import { claudeFallback, deviceClaudeFallback } from "../server/utils/claude-fallback.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import {
  createWorkspace,
  deleteItem,
  deviceSync,
  machineFromToken,
  removeMachine,
  requestDoctor,
  restrictToSkillsFromToken,
  saveItem,
  saveModelRule,
  setAccountSelectionFromToken,
  setPrimary,
  setSkillTarget,
  setTargetDefault,
  unpairMachineFromToken,
  type Db,
} from "../server/utils/everyplace.ts"
import { saveLimitationsFromToken } from "../server/utils/limitations.ts"
import { createTask, deleteTask, listTasks, runTask, TaskBody, TaskUpdate, updateTask } from "../server/utils/tasks.ts"
import { changeActionsAccess } from "../server/utils/teleproxy-actions.ts"
import { proxyEndpoint } from "../server/utils/teleproxy-endpoint.ts"
import { manageReader } from "../server/utils/teleproxy-reader.ts"
import { saveUsageFromToken, setAgentUsageAccess } from "../server/utils/usage.ts"
import { createWebhook, deleteWebhook, rotateWebhookToken, setWebhookEnabled, WebhookBody } from "../server/utils/webhooks.ts"
import { saveWorkflowsFromToken } from "../server/utils/workflows.ts"
import { pairComputer, testDb, byId } from "./helpers.ts"

function createD1Tracker() {
  const authDb = testDb()
  const sqlite = (authDb as Db & { $client: DatabaseSync }).$client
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
            async raw() {
              stmt.setReturnArrays(true)
              return stmt.all(...params)
            },
            async all() {
              // D1 returns batch rows keyed by column name; assert no duplicate column names in a single query.
              const names = stmt.columns().map(column => column.name)
              assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), [], sql)
              return { results: stmt.all(...params) }
            },
            async run() {
              return stmt.run(...params)
            },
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
  const reset = () => {
    queries.length = 0
    batchCalls = 0
    batchQueriesCount = 0
  }
  const rpcs = () => queries.length - batchQueriesCount + batchCalls
  const historyCount = () => (sqlite.prepare("SELECT count(*) AS n FROM history").get() as { n: number }).n
  return { authDb, d1, sqlite, queries, reset, rpcs, getBatchCalls: () => batchCalls, historyCount }
}

function mcpCaller(db: Db, userId = "owner") {
  const handler = defineHandler(agentMcp(db, { user: { id: userId }, scopes: [], clientId: "test", clientName: "test" }))
  return async (name: string, args: Record<string, unknown> = {}) => {
    const response = await handler.fetch(new Request("https://example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }))
    assert.equal(response.status, 200)
    const payload = await response.json() as { error?: { message: string }; result?: { isError?: boolean; content: { text: string }[] } }
    if (payload.error) throw new Error(payload.error.message)
    return payload.result!
  }
}

test("7 MCP read tools take 1 D1 trip when id is provided and preserve exact access errors", async () => {
  const { authDb, d1, reset, rpcs, getBatchCalls } = createD1Tracker()
  await d1.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "stranger", name: "Stranger", email: "stranger@example.org", emailVerified: true },
  ])
  const ws = await createWorkspace(d1, "owner", "Personal")
  const disabled = await createWorkspace(d1, "owner", "Disabled")
  const readNoUsage = await createWorkspace(d1, "owner", "ReadNoUsage")
  const foreign = await createWorkspace(d1, "stranger", "Foreign")

  await setAgentAccess(d1, "owner", ws.id, "read")
  await setAgentUsageAccess(d1, "owner", ws.id, true)
  await setAgentAccess(d1, "owner", readNoUsage.id, "read")
  await setAgentAccess(d1, "stranger", foreign.id, "read")
  await setAgentUsageAccess(d1, "stranger", foreign.id, true)

  const { machineId } = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const now = Date.now()
  const day = new Date(now).toISOString().slice(0, 10)
  await saveUsageFromToken(d1, byId(machineId), { day, updatedAt: now, rows: [] }, now)
  await saveActionsFromToken(d1, byId(machineId), {
    epoch: 0,
    actions: [{ id: "00000000-0000-4000-8000-000000000001", at: now, kind: "revive", actor: "recovery", subjectKind: "thread", subject: "0".repeat(64), outcome: "ok" }],
  }, now)
  await saveWorkflowsFromToken(d1, byId(machineId), {
    day,
    updatedAt: now,
    workflows: {
      version: 1,
      rows: [{
        source: "gateway", intent: "read", actor: "agent", server: "docs", tool: "read",
        runs: 1, attempts: 1, failures: 0, failedRuns: 0, recoveredRuns: 0, unknown: 0, skipped: 0, repeatedRuns: 0,
        confirmed: 0, pending: 0, unattributed: 0, emptySearches: 0, toolErrors: 0, transportErrors: 0, durationMs: 50,
      }],
    },
  }, now)
  await saveLimitationsFromToken(d1, byId(machineId), {
    day,
    updatedAt: now,
    limitations: { version: 1, rows: [{ server: "docs", tool: "read", feedback_type: "issue", reports: 1, completed: 1, blocked: 0 }] },
  }, now)

  const call = mcpCaller(d1, "owner")
  const allTools = [
    ["get_doctor", {}],
    ["list_history", {}],
    ["get_actions", {}],
    ["get_usage", {}],
    ["get_workflows", { days: 7 }],
    ["get_tool_friction", { days: 7 }],
    ["get_my_limitations", { days: 7 }],
  ] as const

  for (const [name, extra] of allTools) {
    reset()
    const reply = await call(name, { id: ws.id, ...extra })
    assert.notEqual(reply.isError, true, `${name} failed: ${reply.content[0]?.text}`)
    assert.equal(rpcs(), 1, `${name} with id should take exactly 1 D1 trip`)
    assert.equal(getBatchCalls(), 1, `${name} with id should dispatch 1 D1 batch`)
  }

  // Disabled / foreign / no-usage workspaces fail with exact 404 messages without leaking data, still in 1 trip.
  for (const name of ["get_doctor", "list_history"] as const) {
    for (const badId of [disabled.id, foreign.id, "ws_missing"]) {
      reset()
      const reply = await call(name, { id: badId })
      assert.equal(reply.isError, true, `${name} should reject ${badId}`)
      assert.equal(reply.content[0]?.text, "Profile unavailable.")
      assert.equal(rpcs(), 1, `${name} error path should take 1 D1 trip`)
    }
  }

  const usageErr = "Usage unavailable. Check list_workspaces and ask the owner to enable usage access on the Usage page."
  for (const name of ["get_actions", "get_usage", "get_workflows", "get_tool_friction", "get_my_limitations"] as const) {
    for (const badId of [disabled.id, readNoUsage.id, foreign.id, "ws_missing"]) {
      reset()
      const reply = await call(name, { id: badId })
      assert.equal(reply.isError, true, `${name} should reject ${badId}`)
      assert.equal(reply.content[0]?.text, usageErr)
      assert.equal(rpcs(), 1, `${name} error path should take 1 D1 trip`)
    }
  }

  // get_my_limitations still returns 400 for an invalid machineId on an enabled workspace in 1 trip.
  reset()
  const badMachine = await call("get_my_limitations", { id: ws.id, machineId: "mc_missing" })
  assert.equal(badMachine.isError, true)
  assert.equal(badMachine.content[0]?.text, "Choose a computer with full access to this profile.")
  assert.equal(rpcs(), 1)

  // Omitting id still works when a single workspace is enabled.
  await setAgentAccess(d1, "owner", readNoUsage.id, "off")
  for (const [name, extra] of allTools) {
    const reply = await call(name, { ...extra })
    assert.notEqual(reply.isError, true, `${name} without id failed: ${reply.content[0]?.text}`)
  }

  // get_my_limitations rejects as Unknown tool when the caller has zero workspaces with usage access (in 1 trip).
  await setAgentUsageAccess(d1, "owner", ws.id, false)
  reset()
  await assert.rejects(call("get_my_limitations", { id: ws.id }), /Unknown tool/)
  assert.equal(rpcs(), 1)
})

test("everyplace.ts write helpers collapse D1 trips and preserve error precedence and apikey cleanup guard", async () => {
  const { authDb, d1, sqlite, reset, rpcs, getBatchCalls, historyCount } = createD1Tracker()
  const ws = await createWorkspace(d1, "owner", "Personal")
  const m1 = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const m2 = await pairComputer(authDb, "owner", ws.id, "Desktop")
  const skillsOnly = await pairComputer(authDb, "owner", ws.id, "Limited", true)
  sqlite.prepare("UPDATE machines SET skill_targets = 1, connection_targets = 1, agent_files = '[]' WHERE id IN (?, ?)").run(m1.machineId, m2.machineId)

  const skill = await saveItem(d1, "owner", ws.id, { kind: "skill", name: "notes", body: "Notes" })
  const conn = await saveItem(d1, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })

  // 1. setTargetDefault: 1 trip (down from 2)
  reset()
  const rev1 = await setTargetDefault(d1, "owner", ws.id, { itemIds: [skill.id], agent: "codex", enabled: false })
  assert.equal(rpcs(), 1)
  assert.equal(getBatchCalls(), 1)
  assert.equal(rev1.revision, (sqlite.prepare("SELECT revision FROM workspaces WHERE id = ?").get(ws.id) as { revision: number }).revision)
  const beforeBadTarget = historyCount()
  await assert.rejects(setTargetDefault(d1, "stranger", ws.id, { itemIds: [skill.id], agent: "codex", enabled: true }), { status: 404 })
  assert.equal(historyCount(), beforeBadTarget)

  // 2. setSkillTarget: 2 trips (down from 3)
  reset()
  const rev2 = await setSkillTarget(d1, "owner", ws.id, m1.machineId, { itemId: skill.id, agent: "codex", enabled: true })
  assert.equal(rpcs(), 2)
  assert.equal(rev2.revision, (sqlite.prepare("SELECT revision FROM workspaces WHERE id = ?").get(ws.id) as { revision: number }).revision)
  reset()
  await assert.rejects(setSkillTarget(d1, "stranger", ws.id, m1.machineId, { itemId: skill.id, agent: "codex", enabled: false }), { status: 404 })
  assert.equal(rpcs(), 1)
  await assert.rejects(setSkillTarget(d1, "owner", ws.id, skillsOnly.machineId, { itemId: conn.id, agent: "codex", enabled: false }), { status: 409 })

  // 3. setPrimary: 1 trip (down from 2), exact 404 vs 409 and no stale changes() history leak
  reset()
  assert.deepEqual(await setPrimary(d1, "owner", ws.id, m1.machineId, null), { primaryMachineId: m1.machineId })
  assert.equal(rpcs(), 1)
  assert.equal(getBatchCalls(), 1)
  const histAfterPrimary = historyCount()
  reset()
  await assert.rejects(setPrimary(d1, "stranger", ws.id, m2.machineId, m1.machineId), { status: 404 })
  assert.equal(rpcs(), 1)
  assert.equal(historyCount(), histAfterPrimary)
  assert.equal((sqlite.prepare("SELECT primary_machine_id FROM workspaces WHERE id = ?").get(ws.id) as { primary_machine_id: string }).primary_machine_id, m1.machineId)
  reset()
  await assert.rejects(setPrimary(d1, "owner", ws.id, m2.machineId, null), { status: 409 })
  assert.equal(rpcs(), 1)
  assert.equal(historyCount(), histAfterPrimary)

  // 4. requestDoctor: 1 trip (down from 2), 404 on stranger with 0 updates/history
  reset()
  const doc = await requestDoctor(d1, "owner", ws.id)
  assert.equal(rpcs(), 1)
  assert.equal(getBatchCalls(), 1)
  assert.equal(doc.computers, 3)
  const histAfterDoctor = historyCount()
  reset()
  await assert.rejects(requestDoctor(d1, "stranger", ws.id), { status: 404 })
  assert.equal(rpcs(), 1)
  assert.equal(historyCount(), histAfterDoctor)
  reset()
  await assert.rejects(requestDoctor(d1, "owner", ws.id, "mc_missing"), { status: 404 })
  assert.equal(rpcs(), 1)
  assert.equal(historyCount(), histAfterDoctor)

  // 5. saveModelRule: 2 trips (down from 3), 404 -> 409 -> 404 precedence
  const currentRev = (sqlite.prepare("SELECT revision FROM workspaces WHERE id = ?").get(ws.id) as { revision: number }).revision
  reset()
  await saveModelRule(d1, "owner", ws.id, { revision: currentRev, machineId: m1.machineId, target: "codex", defaults: { model: "gpt-5" } })
  assert.equal(rpcs(), 2)
  reset()
  await assert.rejects(saveModelRule(d1, "stranger", ws.id, { revision: currentRev + 1, machineId: m1.machineId, target: "codex", defaults: {} }), { status: 404 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveModelRule(d1, "owner", ws.id, { revision: currentRev, machineId: "mc_missing", target: "codex", defaults: {} }), { status: 409 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveModelRule(d1, "owner", ws.id, { revision: currentRev + 1, machineId: "mc_missing", target: "codex", defaults: {} }), { status: 404 })
  assert.equal(rpcs(), 1)

  // 6. saveItem create with instruction + machineId: 2 trips (down from 4)
  reset()
  const inst = await saveItem(d1, "owner", ws.id, { kind: "instruction", name: "local.md", body: "Local rule", machineId: m1.machineId })
  assert.equal(rpcs(), 2)
  const excl = await d1.select().from(skillExclusions).where(eq(skillExclusions.itemId, inst.id))
  assert.equal(excl.some(e => e.machineId === m1.machineId), false)
  assert.equal(excl.some(e => e.machineId === m2.machineId), true)
  reset()
  await assert.rejects(saveItem(d1, "stranger", ws.id, { kind: "instruction", name: "bad.md", body: "x", machineId: "mc_missing" }), { status: 404 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveItem(d1, "owner", ws.id, { kind: "instruction", name: "bad.md", body: "x", profile: "Wrong", machineId: "mc_missing" }), { status: 409 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveItem(d1, "owner", ws.id, { kind: "instruction", name: "bad.md", body: "x", machineId: "mc_missing" }), { status: 404 })
  assert.equal(rpcs(), 1)

  // 7. deleteItem: 2 trips (down from 3), 1 trip on 404
  reset()
  assert.deepEqual(await deleteItem(d1, "owner", ws.id, inst.id), { ok: true })
  assert.equal(rpcs(), 2)
  reset()
  await assert.rejects(deleteItem(d1, "stranger", ws.id, skill.id), { status: 404 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(deleteItem(d1, "owner", ws.id, "it_missing"), { status: 404 })
  assert.equal(rpcs(), 1)

  // 8. removeMachine: 2 trips (down from 4), deletes apikey ONLY when machine row is actually deleted
  const [m2Row] = await d1.select({ keyId: everyplaceMachines.keyId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, m2.machineId))
  assert.equal((await d1.select().from(apikey).where(eq(apikey.id, m2Row!.keyId))).length, 1)
  reset()
  assert.deepEqual(await removeMachine(d1, "owner", ws.id, m2.machineId), { ok: true })
  assert.equal(rpcs(), 2)
  assert.equal((await d1.select().from(apikey).where(eq(apikey.id, m2Row!.keyId))).length, 0)
  reset()
  await assert.rejects(removeMachine(d1, "stranger", ws.id, m1.machineId), { status: 404 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(removeMachine(d1, "owner", ws.id, "mc_missing"), { status: 404 })
  assert.equal(rpcs(), 1)

  // Guard check: if machine deletion is aborted/skipped, apikey stays intact (NOT EXISTS guard, not changes()).
  const [m1Row] = await d1.select({ keyId: everyplaceMachines.keyId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, m1.machineId))
  sqlite.exec(`CREATE TRIGGER block_m1_delete BEFORE DELETE ON machines WHEN OLD.id = '${m1.machineId}' BEGIN SELECT RAISE(IGNORE); END`)
  try {
    await assert.rejects(removeMachine(d1, "owner", ws.id, m1.machineId), { status: 404 })
    assert.equal((await d1.select().from(apikey).where(eq(apikey.id, m1Row!.keyId))).length, 1)
  } finally {
    sqlite.exec("DROP TRIGGER block_m1_delete")
  }
})

test("inlined device routes (account-selection, skills-only, unpair) cut D1 trips and enforce 401/403/422", async () => {
  const { authDb, d1, reset, rpcs, historyCount } = createD1Tracker()
  const ws = await createWorkspace(d1, "owner", "Personal")
  const full = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const limited = await pairComputer(authDb, "owner", ws.id, "Phone", true)
  const fullAuth = `Bearer ${full.token}`
  const limitedAuth = `Bearer ${limited.token}`

  await deviceSync(d1, await machineFromToken(d1, fullAuth), {
    applied: 0,
    since: 0,
    setup: { skills: {}, routing: { claude: "default", codex: "default" }, claudeAccounts: ["max-1", "max-2"] },
  })

  // 1. account-selection: 1 trip auth+read + 2 trips withHistory(mergeable) = 3 trips (down from 4)
  reset()
  assert.deepEqual(await setAccountSelectionFromToken(d1, fullAuth, { provider: "claude", choice: "max-1" }), { accountSelection: { claude: "max-1" } })
  assert.equal(rpcs(), 3)
  reset()
  await assert.rejects(setAccountSelectionFromToken(d1, "Bearer lo_invalid", { provider: "claude", choice: "max-1" }), { status: 401 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(setAccountSelectionFromToken(d1, limitedAuth, { provider: "claude", choice: "max-1" }), { status: 403 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(setAccountSelectionFromToken(d1, fullAuth, { provider: "claude", choice: "missing" }), { status: 422 })
  assert.equal(rpcs(), 1)

  // 2. skills-only: 3 trips on first transition (down from 4), 1 trip when already skillsOnly (down from 4)
  reset()
  assert.deepEqual(await restrictToSkillsFromToken(d1, fullAuth), { skillsOnly: true })
  assert.equal(rpcs(), 3)
  const histAfterRestrict = historyCount()
  reset()
  assert.deepEqual(await restrictToSkillsFromToken(d1, fullAuth), { skillsOnly: true })
  assert.equal(rpcs(), 1)
  assert.equal(historyCount(), histAfterRestrict)
  reset()
  await assert.rejects(restrictToSkillsFromToken(d1, "Bearer lo_invalid"), { status: 401 })
  assert.equal(rpcs(), 1)

  // 3. unpair: 2 trips (down from 4), deletes machine + apikey + records machine.removed
  const [fullRow] = await d1.select({ keyId: everyplaceMachines.keyId }).from(everyplaceMachines).where(eq(everyplaceMachines.id, full.machineId))
  reset()
  assert.deepEqual(await unpairMachineFromToken(d1, fullAuth), { ok: true })
  assert.equal(rpcs(), 2)
  assert.equal((await d1.select().from(everyplaceMachines).where(eq(everyplaceMachines.id, full.machineId))).length, 0)
  assert.equal((await d1.select().from(apikey).where(eq(apikey.id, fullRow!.keyId))).length, 0)
  const removedEvent = (await d1.select().from(history).where(eq(history.subject, `machine:${full.machineId}`))).find(e => e.type === "machine.removed")
  assert.equal(removedEvent?.actor, `machine:${full.machineId}`)
  reset()
  await assert.rejects(unpairMachineFromToken(d1, fullAuth), { status: 401 })
  assert.equal(rpcs(), 1)
})

test("claude-fallback, connection-inventory, teleproxy-endpoint/reader/actions, tasks and webhooks batch D1 trips", async () => {
  const { authDb, d1, sqlite, queries, reset, rpcs, getBatchCalls, historyCount } = createD1Tracker()
  const ws = await createWorkspace(d1, "owner", "Personal")
  const primary = await pairComputer(authDb, "owner", ws.id, "Server")
  const other = await pairComputer(authDb, "owner", ws.id, "Laptop")
  const limited = await pairComputer(authDb, "owner", ws.id, "Limited", true)
  await setPrimary(d1, "owner", ws.id, primary.machineId, null)
  const primaryAuth = `Bearer ${primary.token}`

  // 1. claudeFallback write (1 trip) & deviceClaudeFallback read (1 trip)
  const rule = { appliesTo: "sdk" as const, remainingPercent: 10 }
  reset()
  const savedFallback = await claudeFallback(d1, "owner", ws.id, "owner", { machineId: primary.machineId, revision: 0, rule, allowDeviceEdits: true })
  assert.equal(rpcs(), 1)
  assert.equal(getBatchCalls(), 1)
  assert.equal(savedFallback.revision, 1)
  const histAfterFb = historyCount()
  await assert.rejects(claudeFallback(d1, "stranger", ws.id, "stranger", { machineId: primary.machineId, revision: 1, rule }), { status: 404 })
  await assert.rejects(claudeFallback(d1, "stranger", ws.id, "", { machineId: primary.machineId, revision: 1, rule }), { status: 404 })
  await assert.rejects(claudeFallback(d1, "owner", ws.id, "", { machineId: primary.machineId, revision: 1, rule }), { status: 403 })
  await assert.rejects(claudeFallback(d1, "owner", ws.id, "owner", { machineId: primary.machineId, revision: 0, rule }), { status: 409 })
  assert.equal(historyCount(), histAfterFb)

  reset()
  assert.deepEqual(await deviceClaudeFallback(d1, primaryAuth, "owner", {}), { machineId: primary.machineId, revision: 1, rule })
  assert.equal(rpcs(), 1)

  // 2. saveInventory: 1 trip without connections (v0 & v1), 2 trips with connections
  reset()
  assert.deepEqual(await saveInventory(d1, "owner", ws.id, { profile: "Personal", version: 0, apps: [] }), { version: 1 })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await saveInventory(d1, "owner", ws.id, { profile: "Personal", version: 1, apps: [{ slug: "github", accounts: ["me"] }] }), { version: 2 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveInventory(d1, "stranger", ws.id, { profile: "Personal", version: 2, apps: [] }), { status: 404 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveInventory(d1, "owner", ws.id, { profile: "Wrong", version: 2, apps: [] }), { status: 409 })
  assert.equal(rpcs(), 1)
  reset()
  await assert.rejects(saveInventory(d1, "owner", ws.id, { profile: "Personal", version: 1, apps: [] }), { status: 409 })
  assert.equal(rpcs(), 1)
  const conn = await saveItem(d1, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  reset()
  assert.deepEqual(await saveInventory(d1, "owner", ws.id, {
    profile: "Personal",
    version: 2,
    apps: [{ slug: "docs", accounts: [], connection: { itemId: conn.id, readVersion: conn.version } }],
  }), { version: 3 })
  assert.equal(rpcs(), 2)

  // 3. proxyEndpoint write: 1 trip
  reset()
  const ep = await proxyEndpoint(d1, "owner", ws.id, "owner", { machineId: primary.machineId, endpoint: { hostname: "proxy.example.org", address: "203.0.113.5" } })
  assert.equal(rpcs(), 1)
  assert.equal(ep.endpoint?.hostname, "proxy.example.org")
  await assert.rejects(proxyEndpoint(d1, "stranger", ws.id, "", { machineId: primary.machineId, endpoint: null }), { status: 404 })
  await assert.rejects(proxyEndpoint(d1, "owner", ws.id, "", { machineId: primary.machineId, endpoint: null }), { status: 403 })
  await assert.rejects(proxyEndpoint(d1, "owner", ws.id, "owner", { machineId: other.machineId, endpoint: null }), { status: 409 })

  // 4. manageReader create & revoke: 1 trip each
  reset()
  const createdReader = await manageReader(d1, "owner", ws.id, "owner", "create")
  assert.equal(rpcs(), 1)
  assert.ok(createdReader.token?.startsWith("epq_"))
  await assert.rejects(manageReader(d1, "owner", ws.id, "owner", "create"), { status: 409 })
  await assert.rejects(manageReader(d1, "stranger", ws.id, "", "revoke"), { status: 404 })
  await assert.rejects(manageReader(d1, "owner", ws.id, "", "revoke"), { status: 403 })
  assert.equal((await d1.select().from(teleproxyReaders).where(eq(teleproxyReaders.workspaceId, ws.id))).length, 1)
  reset()
  assert.deepEqual(await manageReader(d1, "owner", ws.id, "owner", "revoke"), { token: null })
  assert.equal(rpcs(), 1)
  assert.equal((await d1.select().from(teleproxyReaders).where(eq(teleproxyReaders.workspaceId, ws.id))).length, 0)

  // 5. changeActionsAccess grant (1 trip) & revoke (1 trip when missing, 2 when present)
  const grantInput = { id: ws.id, machineId: primary.machineId, repositoryId: "12345", repository: "acme/app", ownerId: "99", workflow: "pullfrog.yml", branch: "main" }
  reset()
  const granted = await changeActionsAccess(d1, "owner", "owner", grantInput)
  assert.equal(rpcs(), 1)
  assert.equal("repository" in granted && granted.repository, "acme/app")
  await assert.rejects(changeActionsAccess(d1, "stranger", "stranger", { ...grantInput, repositoryId: "22222" }), { status: 404 })
  await assert.rejects(changeActionsAccess(d1, "owner", "", { ...grantInput, repositoryId: "22222" }), { status: 403 })
  await assert.rejects(changeActionsAccess(d1, "owner", "owner", { ...grantInput, machineId: other.machineId, repositoryId: "22222" }), { status: 409 })
  await assert.rejects(changeActionsAccess(d1, "owner", "owner", grantInput), { status: 409 })
  assert.equal((await d1.select().from(teleproxyActions)).length, 1)
  reset()
  assert.deepEqual(await changeActionsAccess(d1, "owner", "owner", { id: ws.id, machineId: primary.machineId, repositoryId: "99999" }), { revoked: false, repositoryId: "99999" })
  assert.equal(rpcs(), 1)
  reset()
  assert.deepEqual(await changeActionsAccess(d1, "owner", "owner", { id: ws.id, machineId: primary.machineId, repositoryId: "12345" }), { revoked: true, repositoryId: "12345" })
  assert.equal(rpcs(), 2)

  // 6. Task writes & listTasks rowid covering index plan
  const now = Date.parse("2026-01-15T10:20:00Z")
  const taskBody = v.parse(TaskBody, {
    id: ws.id, name: "Daily", prompt: "Check status.", provider: "claudeAgent", model: "claude-sonnet-5-5",
    project: "everyplace", machineId: primary.machineId, schedule: { every: "hour", timeZone: "UTC" },
  })
  reset()
  const task = await createTask(d1, "owner", taskBody, now)
  assert.equal(rpcs(), 1)
  assert.equal(getBatchCalls(), 1)
  const histAfterTask = historyCount()
  await assert.rejects(createTask(d1, "stranger", { ...taskBody, machineId: "mc_missing" }, now), { status: 404 })
  await assert.rejects(createTask(d1, "owner", { ...taskBody, machineId: "mc_missing" }, now), { status: 404 })
  await assert.rejects(createTask(d1, "owner", { ...taskBody, machineId: limited.machineId }, now), { status: 409 })
  assert.equal(historyCount(), histAfterTask)
  assert.equal((await d1.select().from(webhooks)).length, 1)

  reset()
  await updateTask(d1, "owner", v.parse(TaskUpdate, { id: ws.id, taskId: task.id, name: "Hourly", machineId: other.machineId }), now + 1000)
  assert.equal(rpcs(), 3)
  await assert.rejects(updateTask(d1, "stranger", v.parse(TaskUpdate, { id: ws.id, taskId: task.id, name: "X" }), now + 2000), { status: 404 })
  await assert.rejects(updateTask(d1, "owner", v.parse(TaskUpdate, { id: ws.id, taskId: task.id, machineId: limited.machineId }), now + 2000), { status: 409 })

  reset()
  await runTask(d1, "owner", ws.id, task.id, now + 3000)
  assert.equal(rpcs(), 2)

  reset()
  await listTasks(d1, "owner", ws.id)
  assert.equal(rpcs(), 1)
  const listRunsQuery = queries.find(q => q.sql.includes('"webhook_deliveries"'))!
  const listRunsPlan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${listRunsQuery.sql}`).all(...listRunsQuery.params as (string | number)[]) as { detail: string }[])
    .map(r => r.detail).join(" | ")
  assert.match(listRunsPlan, /USING COVERING INDEX webhook_deliveries_webhook_at_idx/, listRunsPlan)
  assert.match(listRunsPlan, /USING INTEGER PRIMARY KEY \(rowid=\?\)/, listRunsPlan)
  const runsQuery = (sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries").get() as { n: number }).n
  assert.equal(runsQuery, 1)

  reset()
  assert.deepEqual(await deleteTask(d1, "owner", ws.id, task.id), { id: task.id, removed: true })
  assert.equal(rpcs(), 2)
  reset()
  await assert.rejects(deleteTask(d1, "owner", ws.id, task.id), { status: 404 })
  assert.equal(rpcs(), 1)

  // 7. Webhook writes: create/enable/rotate = 1 trip, delete = 2 trips (1 on 404)
  const hookInput = v.parse(WebhookBody, {
    id: ws.id, name: "PRs", prompt: "Review PR.", provider: "claudeAgent", model: "claude-sonnet-5-5",
    project: "everyplace", machineId: primary.machineId,
  })
  reset()
  const hook = await createWebhook(d1, "owner", hookInput)
  assert.equal(rpcs(), 1)
  assert.equal(getBatchCalls(), 1)
  await assert.rejects(createWebhook(d1, "stranger", { ...hookInput, machineId: "mc_missing" }), { status: 404 })
  await assert.rejects(createWebhook(d1, "owner", { ...hookInput, machineId: "mc_missing" }), { status: 404 })
  await assert.rejects(createWebhook(d1, "owner", { ...hookInput, machineId: limited.machineId }), { status: 409 })

  reset()
  assert.deepEqual(await setWebhookEnabled(d1, "owner", { id: ws.id, webhookId: hook.id, enabled: false }), { id: hook.id, enabled: false })
  assert.equal(rpcs(), 1)
  await assert.rejects(setWebhookEnabled(d1, "stranger", { id: ws.id, webhookId: hook.id, enabled: true }), { status: 404 })
  await assert.rejects(setWebhookEnabled(d1, "owner", { id: ws.id, webhookId: "wh_missing", enabled: true }), { status: 404 })

  reset()
  const rotated = await rotateWebhookToken(d1, "owner", ws.id, hook.id)
  assert.equal(rpcs(), 1)
  assert.equal(rotated.id, hook.id)
  await assert.rejects(rotateWebhookToken(d1, "stranger", ws.id, hook.id), { status: 404 })
  await assert.rejects(rotateWebhookToken(d1, "owner", ws.id, "wh_missing"), { status: 404 })

  reset()
  assert.deepEqual(await deleteWebhook(d1, "owner", ws.id, hook.id), { id: hook.id, removed: true })
  assert.equal(rpcs(), 2)
  reset()
  await assert.rejects(deleteWebhook(d1, "owner", ws.id, hook.id), { status: 404 })
  assert.equal(rpcs(), 1)
  assert.equal((await d1.select().from(webhookDeliveries)).length, 0)
})
