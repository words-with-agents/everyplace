import assert from "node:assert/strict"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle as drizzleD1 } from "drizzle-orm/d1"
import { parse } from "valibot"
import { readPreference, readPreferenceName } from "../shared/read-preference.ts"
import { everyplaceMachines, skillActivity, skillExclusions } from "../server/databases/default/everyplace.ts"
import { history } from "../server/databases/default/history.ts"
import { saveInventory } from "../server/utils/connection-inventory.ts"
import { claudeFallback } from "../server/utils/claude-fallback.ts"
import {
  createWorkspace,
  deviceSync,
  deviceSyncFromToken,
  getWorkspace,
  machineFromToken,
  removeMachine,
  requestDoctor,
  saveItem,
  saveModelRule,
  setDiscovery,
  setPrimary,
  setShareSessions,
  setSkillTarget,
  updateMachine,
  type Db,
} from "../server/utils/everyplace.ts"
import { createWebhook, receiveWebhook, WebhookBody } from "../server/utils/webhooks.ts"
import { pairComputer, testDb } from "./helpers.ts"

function sqliteOf(db: Db): DatabaseSync {
  const client: unknown = "$client" in db ? db.$client : undefined
  if (!(client instanceof DatabaseSync)) {
    throw new Error("Expected node:sqlite Drizzle client")
  }
  return client
}

function toSqlParams(values: readonly unknown[]): SQLInputValue[] {
  return values.map(value => {
    if (value === null || value === undefined) return null
    if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value
    if (typeof value === "boolean") return value ? 1 : 0
    if (value instanceof Uint8Array) return value
    if (value instanceof Date) return value.getTime()
    return JSON.stringify(value)
  })
}

function trackedD1() {
  const baseDb = testDb()
  const sqlite = sqliteOf(baseDb)
  const queries: { sql: string; params: SQLInputValue[]; rows: number }[] = []
  const batchSizes: number[] = []
  let rpcs = 0
  let statements = 0

  const runStmt = (sqlText: string, params: SQLInputValue[], mode: "all" | "raw" | "run" | "first") => {
    statements++
    const stmt = sqlite.prepare(sqlText)
    if (mode === "run") {
      const info = stmt.run(...params)
      queries.push({ sql: sqlText, params, rows: 0 })
      return {
        results: [],
        success: true,
        meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
      }
    }
    const cols = stmt.columns().map(col => col.name)
    assert.deepEqual(cols.filter((name, i) => cols.indexOf(name) !== i), [], `Duplicate D1 column name in: ${sqlText}`)
    if (mode === "raw") {
      stmt.setReturnArrays(true)
      const rows = stmt.all(...params)
      queries.push({ sql: sqlText, params, rows: rows.length })
      return rows
    }
    const rows = stmt.all(...params)
    queries.push({ sql: sqlText, params, rows: rows.length })
    if (mode === "first") return rows[0] ?? null
    return { results: rows, success: true, meta: { changes: 0, last_row_id: 0 } }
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
      batchSizes.push(items.length)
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

  const count = (sqlText: string, ...params: SQLInputValue[]) => {
    const row = sqlite.prepare(sqlText).get(...params)
    return row && typeof row.n === "number" ? row.n : 0
  }

  return {
    baseDb,
    d1,
    sqlite,
    queries,
    batchSizes,
    get rpcs() { return rpcs },
    get statements() { return statements },
    totalChanges() {
      const row = sqlite.prepare("SELECT total_changes() AS n").get()
      return row && typeof row.n === "number" ? row.n : 0
    },
    historyCount(workspaceId: string) {
      return count("SELECT count(*) AS n FROM history WHERE workspace_id = ?", workspaceId)
    },
    historyUsageRows(workspaceId: string) {
      return count("SELECT coalesce(rows, 0) AS n FROM history_usage WHERE workspace_id = ?", workspaceId)
    },
    reset() {
      rpcs = 0
      statements = 0
      queries.length = 0
      batchSizes.length = 0
    },
    explain(sqlText: string, params: SQLInputValue[] = []) {
      return sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params).map(r => String(r.detail))
    },
  }
}

test("deviceSyncFromToken: 1-RTT cold sync, 1-RTT idle sync, 2-RTT changed/held/doctor sync (even with readPreference)", async () => {
  const env = trackedD1()
  const ws = await createWorkspace(env.baseDb, "owner", "SyncPerf")
  const { importProfile: profile } = await getWorkspace(env.baseDb, "owner", ws.id)
  const primary = await pairComputer(env.baseDb, "owner", ws.id, "Primary")
  const laptop = await pairComputer(env.baseDb, "owner", ws.id, "Laptop")
  await setPrimary(env.baseDb, "owner", ws.id, primary.machineId, null)
  await updateMachine(env.baseDb, "owner", ws.id, primary.machineId, { cua: { preference: "preferred", instructions: "ok" } })
  await claudeFallback(env.baseDb, "owner", ws.id, "owner", {
    machineId: primary.machineId, revision: 0, rule: { appliesTo: "sdk", remainingPercent: 15 }, allowDeviceEdits: false,
  })
  await setDiscovery(env.baseDb, "owner", ws.id, laptop.machineId, true)
  const hook = await createWebhook(env.baseDb, "owner", parse(WebhookBody, {
    id: ws.id, name: "H", prompt: "go", provider: "claude", model: "claude-sonnet", project: "repo",
  }))
  const [, , , whId, whTok] = new URL(hook.url).pathname.split("/")
  await receiveWebhook(env.baseDb, { id: whId!, token: whTok! }, new Request("https://example.org/h", { method: "POST", body: "{}" }))

  const skill = await saveItem(env.baseDb, "owner", ws.id, { kind: "skill", name: "notes", body: "---\nname: notes\ndescription: Notes\n---\nBody" })
  const conn = await saveItem(env.baseDb, "owner", ws.id, { kind: "connection", name: "GitHub", body: "https://github.example.org/mcp" })
  const inst = await saveItem(env.baseDb, "owner", ws.id, { kind: "instruction", name: "rules.md", body: "Be brief." })
  const script = await saveItem(env.baseDb, "owner", ws.id, { kind: "script", name: "run.sh", body: "echo ok" })

  // Enable skillTargets on laptop so exclusions apply cleanly.
  const laptopAuth = `Bearer ${laptop.token}`
  const laptopMachine = await machineFromToken(env.baseDb, laptopAuth)
  await deviceSync(env.baseDb, laptopMachine, { since: -1, applied: -1, skillFiles: true, skillTargets: true, connectionTargets: true })
  await setSkillTarget(env.baseDb, "owner", ws.id, laptop.machineId, { itemId: skill.id, agent: "codex", enabled: false })

  const wsBeforeRules = await getWorkspace(env.baseDb, "owner", ws.id)
  await saveModelRule(env.baseDb, "owner", ws.id, {
    revision: wsBeforeRules.revision, machineId: null, target: "claude", defaults: { model: "claude-sonnet-4-5" }, remove: false,
  })
  const wsAfterDefault = await getWorkspace(env.baseDb, "owner", ws.id)
  await saveModelRule(env.baseDb, "owner", ws.id, {
    revision: wsAfterDefault.revision, machineId: laptop.machineId, target: "codex", defaults: { model: "gpt-5" }, remove: false,
  })
  const wsAfterLaptopRule = await getWorkspace(env.baseDb, "owner", ws.id)
  await saveModelRule(env.baseDb, "owner", ws.id, {
    revision: wsAfterLaptopRule.revision, machineId: primary.machineId, target: "claude", defaults: { model: "claude-opus-4" }, remove: false,
  })

  // 1. Cold sync WITHOUT readPreference: 1 D1 RTT, exact parity with deviceSync, zero table scans
  const coldReport = {
    since: -1, applied: -1,
    skillFiles: true, skillTargets: true, connectionTargets: true,
    cua: true, claudeFallback: true, modelSettings: true, accountSelection: true,
  }
  const baselineCold = await deviceSync(env.baseDb, await machineFromToken(env.baseDb, laptopAuth), coldReport)
  env.reset()
  const cold = await deviceSyncFromToken(env.d1, laptopAuth, coldReport)
  assert.equal(env.rpcs, 1, "cold sync must take 1 D1 RTT")
  assert.deepEqual(cold, baselineCold, "cold sync parity")
  assert.equal(cold.hooks, true)
  assert.equal(cold.cua, true)
  assert.deepEqual(cold.claudeFallback, { appliesTo: "sdk", remainingPercent: 15 })
  assert.deepEqual(cold.modelRules, { claude: { model: "claude-sonnet-4-5" }, codex: { model: "gpt-5" } })
  assert.deepEqual(cold.accountSelection, {})
  assert.ok(cold.discoveryId)
  assert.equal(cold.items?.length, 4)
  assert.deepEqual(cold.items?.find(i => i.id === skill.id)?.disabledAgents, ["codex"])
  for (const q of env.queries) {
    const plan = env.explain(q.sql, q.params).join(" | ")
    assert.doesNotMatch(plan, /\bSCAN (items|machines|skill_exclusions|connection_inventory)\b/, `scan in ${q.sql}: ${plan}`)
  }

  // 2. Add verified readPreference for laptop; cold sync WITH readPreference STILL takes 1 D1 RTT!
  await saveInventory(env.baseDb, "owner", ws.id, {
    profile, version: 0,
    apps: [{ slug: "github", accounts: ["saved"], connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  const prefBody = readPreference([{ status: "direct", name: "GitHub" }], profile, laptop.machineId)!
  const pref = await saveItem(env.baseDb, "owner", ws.id, {
    kind: "instruction", name: readPreferenceName, body: prefBody, profile, machineId: laptop.machineId,
  })
  const expectedWithPref = await deviceSync(env.baseDb, await machineFromToken(env.baseDb, laptopAuth), coldReport)
  env.reset()
  const coldWithPref = await deviceSyncFromToken(env.d1, laptopAuth, coldReport)
  assert.equal(env.rpcs, 1, "cold sync with readPreference must take 1 D1 RTT")
  assert.deepEqual(coldWithPref, expectedWithPref)
  assert.equal(coldWithPref.items?.find(i => i.id === pref.id)?.body, prefBody)

  // 3. Idle steady-state poll: untouched 1 D1 RTT, 2 statements
  const currentRev = coldWithPref.revision
  env.reset()
  const idle = await deviceSyncFromToken(env.d1, laptopAuth, { ...coldReport, since: currentRev, applied: currentRev })
  assert.equal(env.rpcs, 1, "idle sync must remain 1 D1 RTT")
  assert.deepEqual(env.batchSizes, [2], "idle sync must remain 2 statements")
  assert.equal(idle.items, null)
  assert.equal(idle.revision, currentRev)

  // 4. Changed sync (non-held) WITH readPreference: 2 D1 RTTs
  const editedInst = await saveItem(env.baseDb, "owner", ws.id, { ...inst, body: "Be very brief." })
  env.reset()
  const changedFull = await deviceSyncFromToken(env.d1, laptopAuth, { ...coldReport, since: currentRev, applied: currentRev })
  assert.equal(env.rpcs, 2, "changed non-held sync with readPreference must take 2 D1 RTTs")
  assert.equal(changedFull.revision, currentRev + 1)
  assert.equal(changedFull.items?.find(i => i.id === editedInst.id)?.body, "Be very brief.")
  assert.equal(changedFull.items?.find(i => i.id === pref.id)?.body, prefBody)

  // 5. Changed sync (held) WITH readPreference: 2 D1 RTTs
  const beforeHeldRev = changedFull.revision
  const editedScript = await saveItem(env.baseDb, "owner", ws.id, { ...script, body: "echo updated" })
  env.reset()
  const changedHeld = await deviceSyncFromToken(env.d1, laptopAuth, {
    ...coldReport, since: beforeHeldRev, applied: beforeHeldRev, holdsItems: true,
  })
  assert.equal(env.rpcs, 2, "changed held sync with readPreference must take 2 D1 RTTs")
  assert.equal(changedHeld.revision, beforeHeldRev + 1)
  const heldById = new Map(changedHeld.items!.map(i => [i.id, i]))
  assert.equal(heldById.get(editedScript.id)?.body, "echo updated")
  assert.deepEqual(heldById.get(editedInst.id), { id: editedInst.id, held: true })
  assert.equal("held" in heldById.get(pref.id)!, false)
  assert.equal(heldById.get(pref.id)?.body, prefBody)

  // Held sync drops invalidated readPreference cleanly in 2 D1 RTTs when the connection changes
  const beforeInvalidateRev = changedHeld.revision
  await saveItem(env.baseDb, "owner", ws.id, { ...conn, body: "https://github.example.org/mcp-v2" })
  env.reset()
  const invalidatedHeld = await deviceSyncFromToken(env.d1, laptopAuth, {
    ...coldReport, since: beforeInvalidateRev, applied: beforeInvalidateRev, holdsItems: true,
  })
  assert.equal(env.rpcs, 2, "held sync with invalidated readPreference must take 2 D1 RTTs")
  assert.equal(invalidatedHeld.items?.find(i => i.id === pref.id), undefined)

  // 6. Pending doctorId on cold sync (1 RTT) + doctor completion on unchanged (2 RTTs) & changed revision (2 RTTs)
  const doc1 = await requestDoctor(env.baseDb, "owner", ws.id, laptop.machineId)
  env.reset()
  const coldWithDoctor = await deviceSyncFromToken(env.d1, laptopAuth, coldReport)
  assert.equal(env.rpcs, 1)
  assert.equal(coldWithDoctor.doctorId, doc1.id)

  env.reset()
  const docDoneSameRev = await deviceSyncFromToken(env.d1, laptopAuth, {
    ...coldReport, since: coldWithDoctor.revision, applied: coldWithDoctor.revision, doctor: { id: doc1.id, changed: 1 },
  })
  assert.equal(env.rpcs, 2)
  assert.equal("doctorId" in docDoneSameRev, false)
  assert.equal(docDoneSameRev.items, null)
  assert.equal((await machineFromToken(env.baseDb, laptopAuth)).doctor?.result?.changed, 1)

  const doc2 = await requestDoctor(env.baseDb, "owner", ws.id, laptop.machineId)
  await saveItem(env.baseDb, "owner", ws.id, { kind: "skill", name: "extra-skill", body: "Extra" })
  env.reset()
  const docDoneChangedRev = await deviceSyncFromToken(env.d1, laptopAuth, {
    ...coldReport, since: coldWithDoctor.revision, applied: coldWithDoctor.revision, doctor: { id: doc2.id, changed: 4 },
  })
  assert.equal(env.rpcs, 2, "doctor completion with changed revision must take 2 D1 RTTs")
  assert.equal("doctorId" in docDoneChangedRev, false)
  assert.ok(docDoneChangedRev.items && docDoneChangedRev.items.length > 0)
  assert.equal((await machineFromToken(env.baseDb, laptopAuth)).doctor?.result?.changed, 4)

  // 7. report.applied > workspace.revision clamping and shareSessions: false on cold sync
  await setShareSessions(env.baseDb, "owner", false)
  env.reset()
  const clamped = await deviceSyncFromToken(env.d1, laptopAuth, { since: -1, applied: 9999 })
  assert.equal(env.rpcs, 1)
  assert.equal(clamped.shareSessions, false)
  const storedMachine = (await getWorkspace(env.baseDb, "owner", ws.id)).machines.find(m => m.id === laptop.machineId)!
  assert.equal(storedMachine.revision, clamped.revision)
  assert.ok(storedMachine.revision < 9999)
})

test("cold sync bad conditions: revoked/unknown token (401, 0 updates, 0 leak) and skillsOnly isolation (1 RTT)", async () => {
  const env = trackedD1()
  const ws = await createWorkspace(env.baseDb, "owner", "Isolation")
  const { importProfile: profile } = await getWorkspace(env.baseDb, "owner", ws.id)
  const primary = await pairComputer(env.baseDb, "owner", ws.id, "Primary")
  const restricted = await pairComputer(env.baseDb, "owner", ws.id, "SkillsOnly", true)
  const revoked = await pairComputer(env.baseDb, "owner", ws.id, "Revoked")
  await removeMachine(env.baseDb, "owner", ws.id, revoked.machineId)

  await setPrimary(env.baseDb, "owner", ws.id, primary.machineId, null)
  await updateMachine(env.baseDb, "owner", ws.id, primary.machineId, { cua: { preference: "preferred", instructions: "ok" } })
  await claudeFallback(env.baseDb, "owner", ws.id, "owner", {
    machineId: primary.machineId, revision: 0, rule: { appliesTo: "sdk", remainingPercent: 10 }, allowDeviceEdits: false,
  })
  const hook = await createWebhook(env.baseDb, "owner", parse(WebhookBody, {
    id: ws.id, name: "H", prompt: "go", provider: "claude", model: "claude-sonnet", project: "repo",
  }))
  const [, , , whId, whTok] = new URL(hook.url).pathname.split("/")
  await receiveWebhook(env.baseDb, { id: whId!, token: whTok! }, new Request("https://example.org/h", { method: "POST", body: "{}" }))

  const skill = await saveItem(env.baseDb, "owner", ws.id, { kind: "skill", name: "notes", body: "Skill body" })
  const conn = await saveItem(env.baseDb, "owner", ws.id, { kind: "connection", name: "SecretMCP", body: "https://secret.example.org/mcp" })
  await saveItem(env.baseDb, "owner", ws.id, { kind: "instruction", name: "private.md", body: "Secret instruction" })
  await saveItem(env.baseDb, "owner", ws.id, { kind: "script", name: "secret.sh", body: "echo secret" })
  await saveInventory(env.baseDb, "owner", ws.id, {
    profile, version: 0,
    apps: [{ slug: "secret", accounts: ["saved"], connection: { itemId: conn.id, readVersion: conn.version } }],
  })
  const prefBody = readPreference([{ status: "direct", name: "SecretMCP" }], profile, primary.machineId)!
  await saveItem(env.baseDb, "owner", ws.id, {
    kind: "instruction", name: readPreferenceName, body: prefBody, profile, machineId: primary.machineId,
  })

  // 1. Revoked, unknown, malformed, missing tokens: 401, 0 DB changes, 0 rows leaked in any statement
  for (const badAuth of [`Bearer ${revoked.token}`, "Bearer lo_unknown_token_12345", "Bearer ep_wrong", null]) {
    const beforeChanges = env.totalChanges()
    env.reset()
    await assert.rejects(deviceSyncFromToken(env.d1, badAuth, {
      since: -1, applied: -1, cua: true, claudeFallback: true, modelSettings: true, accountSelection: true,
    }), { status: 401 })
    assert.equal(env.totalChanges() - beforeChanges, 0, `0 writes on invalid auth (${String(badAuth)})`)
    assert.equal(env.queries.every(q => q.rows === 0), true, `0 rows leaked on invalid auth (${String(badAuth)})`)
  }

  // 2. skillsOnly: true machine on cold sync: 1 D1 RTT, only skill items, zero privileged fields
  const skillsAuth = `Bearer ${restricted.token}`
  env.reset()
  const skillsCold = await deviceSyncFromToken(env.d1, skillsAuth, {
    since: -1, applied: -1, cua: true, claudeFallback: true, modelSettings: true, accountSelection: true,
  })
  assert.equal(env.rpcs, 1, "skillsOnly cold sync must take 1 D1 RTT")
  assert.deepEqual(skillsCold.items, [skill])
  assert.equal(skillsCold.skillsOnly, true)
  assert.deepEqual(skillsCold.modelRules, {})
  assert.equal("cua" in skillsCold, false)
  assert.equal("hooks" in skillsCold, false)
  assert.equal("claudeFallback" in skillsCold, false)
  assert.equal("accountSelection" in skillsCold, false)
  // SQL itself returned only 1 item row (the skill) and 0 inventory rows
  const itemsQuery = env.queries.find(q => q.sql.includes('"items"'))!
  assert.equal(itemsQuery.rows, 1)
  const invQuery = env.queries.find(q => q.sql.includes('"connection_inventory"'))!
  assert.equal(invQuery.rows, 0)

  // 3. skillsOnly changed sync (non-held & held): 2 D1 RTTs, same strict isolation
  const skill2 = await saveItem(env.baseDb, "owner", ws.id, { kind: "skill", name: "second", body: "Second" })
  env.reset()
  const skillsChanged = await deviceSyncFromToken(env.d1, skillsAuth, {
    since: skillsCold.revision, applied: skillsCold.revision,
    cua: true, claudeFallback: true, modelSettings: true, accountSelection: true,
  })
  assert.equal(env.rpcs, 2)
  assert.deepEqual(skillsChanged.items, [skill, skill2])
  assert.equal("cua" in skillsChanged, false)
  assert.equal("hooks" in skillsChanged, false)
  assert.equal("claudeFallback" in skillsChanged, false)
  assert.equal("accountSelection" in skillsChanged, false)

  await saveItem(env.baseDb, "owner", ws.id, { ...skill2, body: "Second v2" })
  env.reset()
  const skillsHeld = await deviceSyncFromToken(env.d1, skillsAuth, {
    since: skillsChanged.revision, applied: skillsChanged.revision,
    holdsItems: true, skillFiles: true, cua: true, claudeFallback: true,
  })
  assert.equal(env.rpcs, 2)
  assert.equal(skillsHeld.items?.length, 2)
  assert.equal("cua" in skillsHeld, false)
  assert.equal("hooks" in skillsHeld, false)
  assert.equal("claudeFallback" in skillsHeld, false)
})

test("concurrent revision bump & skillsOnly flip mid-sync fall back cleanly to retry loop", async () => {
  // 1. Concurrent item edit during cold sync (between selectInitial and updateMachine)
  let bumpOnce: (() => void) | undefined
  const db1 = testDb({
    logQuery(query) {
      if (!bumpOnce || !query.includes('inner join "items"')) return
      const run = bumpOnce
      bumpOnce = undefined
      run()
    },
  })
  const ws1 = await createWorkspace(db1, "owner", "Race1")
  const box1 = await pairComputer(db1, "owner", ws1.id, "Laptop")
  const item1 = await saveItem(db1, "owner", ws1.id, { kind: "instruction", name: "a.md", body: "v1" })
  bumpOnce = () => {
    sqliteOf(db1).prepare("UPDATE items SET body = 'v2', version = 2 WHERE id = ?").run(item1.id)
  }
  const res1 = await deviceSyncFromToken(db1, `Bearer ${box1.token}`, { since: -1, applied: -1 })
  assert.equal(bumpOnce, undefined)
  assert.equal(res1.revision, 2)
  assert.equal(res1.items?.find(i => i.id === item1.id)?.body, "v2")

  // 2. Concurrent skillsOnly flip + new connection URL during cold sync: must retry and never leak connection
  let flipOnce: (() => void) | undefined
  const db2 = testDb({
    logQuery(query) {
      if (!flipOnce || !query.includes('inner join "items"')) return
      const run = flipOnce
      flipOnce = undefined
      run()
    },
  })
  const ws2 = await createWorkspace(db2, "owner", "Race2")
  const box2 = await pairComputer(db2, "owner", ws2.id, "Laptop")
  const conn2 = await saveItem(db2, "owner", ws2.id, { kind: "connection", name: "Work", body: "https://old.example.org/mcp" })
  flipOnce = () => {
    sqliteOf(db2).prepare("UPDATE machines SET skills_only = 1 WHERE id = ?").run(box2.machineId)
    sqliteOf(db2).prepare("UPDATE items SET body = 'https://new.example.org/mcp' WHERE id = ?").run(conn2.id)
  }
  const res2 = await deviceSyncFromToken(db2, `Bearer ${box2.token}`, { since: -1, applied: -1 })
  assert.equal(flipOnce, undefined)
  assert.equal(res2.skillsOnly, true)
  assert.deepEqual(res2.items, [])

  // 3. Concurrent revision bump during changed sync (between selectInitial and readDeviceSync update)
  let bumpChangedOnce: (() => void) | undefined
  const db3 = testDb({
    logQuery(query) {
      if (!bumpChangedOnce || !query.includes('from "items"')) return
      const run = bumpChangedOnce
      bumpChangedOnce = undefined
      run()
    },
  })
  const ws3 = await createWorkspace(db3, "owner", "Race3")
  const box3 = await pairComputer(db3, "owner", ws3.id, "Laptop")
  const item3 = await saveItem(db3, "owner", ws3.id, { kind: "instruction", name: "b.md", body: "v1" })
  bumpChangedOnce = () => {
    sqliteOf(db3).prepare("UPDATE items SET body = 'v2', version = 2 WHERE id = ?").run(item3.id)
  }
  const res3 = await deviceSyncFromToken(db3, `Bearer ${box3.token}`, { since: 0, applied: 0 })
  assert.equal(bumpChangedOnce, undefined)
  assert.equal(res3.revision, 2)
  assert.equal(res3.items?.find(i => i.id === item3.id)?.body, "v2")
})

test("saveItem create takes 1 D1 RTT and preserves 404 stranger, 409 profile mismatch, and 409 duplicate with 0 phantom history", async () => {
  const env = trackedD1()
  const ws = await createWorkspace(env.baseDb, "owner", "Personal")
  const laptop = await pairComputer(env.baseDb, "owner", ws.id, "Laptop")
  await deviceSync(env.baseDb, await machineFromToken(env.baseDb, `Bearer ${laptop.token}`), { since: -1, applied: -1, agentFiles: [] })

  // 1. Happy path create (skill, connection, script, instruction): 1 D1 RTT each!
  env.reset()
  const skill = await saveItem(env.d1, "owner", ws.id, { kind: "skill", name: "notes", body: "Notes", profile: "Personal" })
  assert.equal(env.rpcs, 1, "saveItem create (skill) must take 1 D1 RTT")
  assert.equal(skill.version, 1)
  assert.equal(skill.name, "notes")
  assert.equal((await env.baseDb.select().from(skillActivity).where(eq(skillActivity.itemId, skill.id))).length, 1)

  env.reset()
  const inst1 = await saveItem(env.d1, "owner", ws.id, { kind: "instruction", name: "tone.md", body: "Concise." })
  assert.equal(env.rpcs, 1, "saveItem create (instruction) must take 1 D1 RTT")
  // Exclude claude on all instructions so keepInstructionsOffStatement is exercised on subsequent creates
  await setSkillTarget(env.baseDb, "owner", ws.id, laptop.machineId, { itemId: inst1.id, agent: "claude", enabled: false })

  env.reset()
  const inst2 = await saveItem(env.d1, "owner", ws.id, { kind: "instruction", name: "style.md", body: "Plain." })
  assert.equal(env.rpcs, 1, "saveItem create (instruction with exclusion inheritance) must take 1 D1 RTT")
  const inherited = await env.baseDb.select().from(skillExclusions).where(eq(skillExclusions.itemId, inst2.id))
  assert.deepEqual(inherited.map(e => e.agent), ["claude"])

  // owned = true with matching profile: still 1 D1 RTT
  env.reset()
  const conn = await saveItem(env.d1, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp", profile: "Personal" }, undefined, true)
  assert.equal(env.rpcs, 1)
  assert.equal(conn.version, 1)

  // 2. Stranger -> 404 in 1 D1 RTT, 0 items/history/usage/exclusions written (even for instruction!)
  const revBeforeErrors = (await getWorkspace(env.baseDb, "owner", ws.id)).revision
  const histBeforeErrors = env.historyCount(ws.id)
  const usageBeforeErrors = env.historyUsageRows(ws.id)
  const exclBeforeErrors = (await env.baseDb.select().from(skillExclusions)).length

  env.reset()
  await assert.rejects(
    saveItem(env.d1, "stranger", ws.id, { kind: "instruction", name: "hack.md", body: "Nope" }),
    { status: 404, message: "No profile with that id." },
  )
  assert.equal(env.rpcs, 1)
  assert.equal(env.historyCount(ws.id), histBeforeErrors)
  assert.equal(env.historyUsageRows(ws.id), usageBeforeErrors)
  assert.equal((await env.baseDb.select().from(skillExclusions)).length, exclBeforeErrors)
  assert.equal((await getWorkspace(env.baseDb, "owner", ws.id)).revision, revBeforeErrors)

  // 3. Profile mismatch -> 409 in 1 D1 RTT (takes precedence even if duplicate name exists!), 0 history written
  env.reset()
  await assert.rejects(
    saveItem(env.d1, "owner", ws.id, { kind: "skill", name: "notes", body: "Other", profile: "Work" }),
    { status: 409, message: "This import targets a different profile." },
  )
  assert.equal(env.rpcs, 1)
  assert.equal(env.historyCount(ws.id), histBeforeErrors)
  assert.equal(env.historyUsageRows(ws.id), usageBeforeErrors)
  assert.equal((await getWorkspace(env.baseDb, "owner", ws.id)).revision, revBeforeErrors)

  // 4. Duplicate (workspace_id, kind, name) right after a real DML write (changes() > 0) -> 409, 0 phantom history or usage!
  await env.baseDb.update(everyplaceMachines).set({ lastSeen: Date.now() }).where(eq(everyplaceMachines.id, laptop.machineId))
  const actBeforeDup = (await env.baseDb.select().from(skillActivity)).length
  env.reset()
  await assert.rejects(
    saveItem(env.d1, "owner", ws.id, { kind: "skill", name: "notes", body: "Dup" }),
    { status: 409, message: "This profile already has a skill named notes." },
  )
  assert.equal(env.rpcs, 1)
  assert.equal(env.historyCount(ws.id), histBeforeErrors, "duplicate must write 0 history rows")
  assert.equal(env.historyUsageRows(ws.id), usageBeforeErrors, "duplicate must write 0 history_usage rows")
  assert.equal((await env.baseDb.select().from(skillActivity)).length, actBeforeDup, "duplicate must write 0 skill_activity rows")
  assert.equal((await getWorkspace(env.baseDb, "owner", ws.id)).revision, revBeforeErrors, "duplicate must not bump revision")

  // Duplicate instruction also leaves 0 phantom history and 0 exclusions
  env.reset()
  await assert.rejects(
    saveItem(env.d1, "owner", ws.id, { kind: "instruction", name: "tone.md", body: "Dup" }),
    { status: 409, message: "This profile already has an instruction named tone.md." },
  )
  assert.equal(env.rpcs, 1)
  assert.equal(env.historyCount(ws.id), histBeforeErrors)
  assert.equal(env.historyUsageRows(ws.id), usageBeforeErrors)
  assert.equal((await env.baseDb.select().from(skillExclusions)).length, exclBeforeErrors)
})

test("updateMachine & setDiscovery take 2 D1 RTTs (including accountSelection) with history merge and exact error semantics", async () => {
  const env = trackedD1()
  const ws = await createWorkspace(env.baseDb, "owner", "Machines")
  const otherWs = await createWorkspace(env.baseDb, "owner", "Other")
  const box = await pairComputer(env.baseDb, "owner", ws.id, "Laptop")
  const skillsBox = await pairComputer(env.baseDb, "owner", ws.id, "SkillsOnly", true)

  // Report signed-in accounts so accountSelection checks pass
  await deviceSync(env.baseDb, await machineFromToken(env.baseDb, `Bearer ${box.token}`), {
    since: -1, applied: -1,
    setup: {
      skills: { claude: { everyplace: 0, elsewhere: 0 }, codex: { everyplace: 0, elsewhere: 0 }, antigravity: { everyplace: 0, elsewhere: 0 } },
      routing: { claude: "default", codex: "default" },
      claudeAccounts: ["work", "personal"],
      codexAccounts: ["main"],
    },
  })

  // 1. updateMachine (name + icon): 2 D1 RTTs
  env.reset()
  await updateMachine(env.d1, "owner", ws.id, box.machineId, { name: "Studio", icon: "desktop" })
  assert.equal(env.rpcs, 2, "updateMachine (name+icon) must take 2 D1 RTTs")

  // 2. updateMachine (accountSelection, owned=false): 2 D1 RTTs (down from 4!) and merges into previous machine.updated history row
  const histAfterRename = env.historyCount(ws.id)
  env.reset()
  await updateMachine(env.d1, "owner", ws.id, box.machineId, { accountSelection: { provider: "claude", choice: "work" } })
  assert.equal(env.rpcs, 2, "updateMachine (accountSelection, owned=false) must take 2 D1 RTTs")
  assert.equal(env.historyCount(ws.id), histAfterRename, "rapid machine.updated events must merge in history")
  const mergedRow = (await env.baseDb.select().from(history).where(eq(history.subject, `machine:${box.machineId}`)))
    .find(r => r.type === "machine.updated")
  assert.ok(mergedRow && typeof mergedRow.data === "object" && mergedRow.data !== null && "fields" in mergedRow.data)
  assert.deepEqual(mergedRow.data.fields, ["name", "icon", "accountSelection"])

  // 3. updateMachine (accountSelection, owned=true): 2 D1 RTTs
  env.reset()
  await updateMachine(env.d1, "owner", ws.id, box.machineId, { accountSelection: { provider: "codex", choice: "main" } }, true)
  assert.equal(env.rpcs, 2, "updateMachine (accountSelection, owned=true) must take 2 D1 RTTs")
  const afterSel = (await getWorkspace(env.baseDb, "owner", ws.id)).machines.find(m => m.id === box.machineId)!
  assert.deepEqual(afterSel.accountSelection, { claude: "work", codex: "main" })

  // 4. setDiscovery (on & off): 2 D1 RTTs each!
  env.reset()
  await setDiscovery(env.d1, "owner", ws.id, box.machineId, true)
  assert.equal(env.rpcs, 2, "setDiscovery(true) must take 2 D1 RTTs")
  assert.ok((await machineFromToken(env.baseDb, `Bearer ${box.token}`)).discoveryId)

  env.reset()
  await setDiscovery(env.d1, "owner", ws.id, box.machineId, false)
  assert.equal(env.rpcs, 2, "setDiscovery(false) must take 2 D1 RTTs")
  assert.equal((await machineFromToken(env.baseDb, `Bearer ${box.token}`)).discoveryId, null)

  // 5. Bad conditions: stranger (404 in 1 RTT, 0 writes), wrong workspace (404), skillsOnly cua (404), invalid account (422 in 1 RTT, 0 writes)
  const beforeBad = env.totalChanges()
  const usageBeforeBad = env.historyUsageRows(ws.id)

  env.reset()
  await assert.rejects(updateMachine(env.d1, "stranger", ws.id, box.machineId, { name: "Evil" }), { status: 404 })
  assert.equal(env.rpcs, 1)

  env.reset()
  await assert.rejects(updateMachine(env.d1, "stranger", ws.id, box.machineId, { accountSelection: { provider: "claude", choice: "work" } }), { status: 404 })
  assert.equal(env.rpcs, 1)

  env.reset()
  await assert.rejects(setDiscovery(env.d1, "stranger", ws.id, box.machineId, true), { status: 404 })
  assert.equal(env.rpcs, 1)

  await assert.rejects(updateMachine(env.d1, "owner", otherWs.id, box.machineId, { name: "WrongWs" }), { status: 404 })
  await assert.rejects(setDiscovery(env.d1, "owner", otherWs.id, box.machineId, true), { status: 404 })
  await assert.rejects(updateMachine(env.d1, "owner", ws.id, skillsBox.machineId, { cua: { preference: "preferred", instructions: "" } }), { status: 404 })

  env.reset()
  await assert.rejects(
    updateMachine(env.d1, "owner", ws.id, box.machineId, { accountSelection: { provider: "claude", choice: "ghost" } }),
    { status: 422 },
  )
  assert.equal(env.rpcs, 1)

  assert.equal(env.totalChanges() - beforeBad, 0, "rejected updateMachine/setDiscovery must write 0 rows")
  assert.equal(env.historyUsageRows(ws.id), usageBeforeBad)
})
