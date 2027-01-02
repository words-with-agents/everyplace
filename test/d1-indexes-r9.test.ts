import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-sqlite"
import { deviceCode, invitation, organization, user } from "../server/databases/default/auth.ts"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import {
  createWorkspace,
  deviceSync,
  getWorkspace,
  machineFromToken,
  saveItem,
  setSkillTarget,
  setTargetDefault,
  type Db,
} from "../server/utils/everyplace.ts"
import { organizationDirectory, workspaceIndex } from "../server/utils/organizations.ts"
import { pairComputer, seededDb } from "./helpers.ts"

const MIGRATION_DIR = "20261226222155_auth_indexes_and_instruction_exclusions"

type LoggedQuery = { sql: string; params: SQLInputValue[] }

function toSqlParams(params: unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array) {
      return value
    }
    return String(value)
  })
}

function explain(sqlite: DatabaseSync, sqlText: string, params: SQLInputValue[] = []): string {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...params)
  return rows.map((row) => String(row.detail ?? "")).join(" | ")
}

function openLoggedDb() {
  const { db: base, migrate } = seededDb()
  migrate()
  const sqlite = base.$client
  const logged: LoggedQuery[] = []
  const db: Db = drizzle({
    client: sqlite,
    logger: {
      logQuery(query, params) {
        logged.push({ sql: query, params: toSqlParams(params) })
      },
    },
  })
  return { db, sqlite, logged }
}

function countQuery(sqlite: DatabaseSync, sqlText: string, ...params: SQLInputValue[]): number {
  const row = sqlite.prepare(sqlText).get(...params)
  return Number(row?.n ?? 0)
}

test("migration metadata, idempotency, upgrade path, and dead automatic row cleanup preserve workspace and sync parity", async () => {
  const root = new URL("../server/databases/default/migrations/", import.meta.url)
  const dirs = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  const manifestRaw: unknown = JSON.parse(readFileSync(new URL("d1-migrations.json", root), "utf8"))
  assert.equal(typeof manifestRaw, "object")
  assert.ok(manifestRaw !== null && !Array.isArray(manifestRaw))
  const manifest = Object.entries(manifestRaw)
  assert.deepEqual(manifest.map(([dir]) => dir), dirs)
  manifest.forEach(([, filename], index) => {
    assert.equal(typeof filename, "string")
    assert.ok(String(filename).startsWith(`${String(index).padStart(4, "0")}_`), `Unexpected prefix at ${index}: ${String(filename)}`)
  })

  const migrationSql = readFileSync(new URL(`${MIGRATION_DIR}/migration.sql`, root), "utf8")
  for (const idx of [
    "account_provider_account_idx",
    "device_code_user_id_idx",
    "verification_expires_at_idx",
    "invitation_pending_email_idx",
  ]) {
    assert.ok(migrationSql.includes(`CREATE INDEX IF NOT EXISTS \`${idx}\``), `Missing idempotent CREATE INDEX for ${idx}`)
  }

  // Upgrade from pre-migration database with populated auth rows and opt-in items.
  const { db, migrate } = seededDb(MIGRATION_DIR, ["20270102103722_agent_memory"])
  const sqlite = db.$client
  const now = Date.now()
  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "guest", name: "Guest", email: "guest@example.org", emailVerified: true },
  ])
  sqlite.exec(`
    INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
      VALUES ('acc1', 'gh-42', 'github', 'owner', ${now}, ${now});
    INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
      VALUES ('ver1', 'email:owner', 'tok', ${now - 1000}, ${now}, ${now});
    INSERT INTO device_code (id, device_code, user_code, user_id, expires_at, status)
      VALUES ('dc1', 'dev_code_1', 'ABCD1234', 'owner', ${now + 60_000}, 'approved');
    INSERT INTO organization (id, name, slug, created_at)
      VALUES ('org1', 'Acme', 'acme', ${now});
    INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id)
      VALUES ('inv1', 'org1', 'guest@example.org', 'member', 'pending', ${now + 60_000}, ${now}, 'owner');
  `)

  const ws = await createWorkspace(db, "owner", "Work")
  const laptopId = "mc_r9laptop01"
  const desktopId = "mc_r9desktop2"
  sqlite.exec(`
    INSERT INTO machines (id, workspace_id, name, token_hash, last_seen, skill_targets, connection_targets, skill_files, agent_files, created_at)
      VALUES ('${laptopId}', '${ws.id}', 'Laptop', 'tok_r9_laptop', ${now}, 1, 1, 1, '[]', ${now}),
             ('${desktopId}', '${ws.id}', 'Desktop', 'tok_r9_desktop', ${now}, 1, 1, 1, '[]', ${now});
  `)

  const optInSkill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "optin-skill", body: "Skill body", machineId: laptopId })
  const optInConn = await saveItem(db, "owner", ws.id, { kind: "connection", name: "OptInConn", body: "https://example.org/mcp", machineId: laptopId })
  const optInInstr = await saveItem(db, "owner", ws.id, { kind: "instruction", name: "optin.md", body: "Only laptop.", machineId: laptopId })
  // Manual override (automatic = 0) on opt-in skill and opt-in instruction must survive migration.
  await setSkillTarget(db, "owner", ws.id, laptopId, { itemId: optInSkill.id, agent: "codex", enabled: true })
  await setSkillTarget(db, "owner", ws.id, laptopId, { itemId: optInInstr.id, agent: "claude", enabled: false })

  // Pre-migration: opt-in skill (3 remaining automatic rows) + opt-in connection (4 automatic rows) = 7 dead rows.
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE automatic = 1 AND item_id IN (SELECT id FROM items WHERE kind <> 'instruction')"),
    7,
  )
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE automatic = 1 AND item_id = ?", optInInstr.id),
    4,
  )

  const preWs = await getWorkspace(db, "owner", ws.id)
  const laptopMachine = { id: laptopId, workspaceId: ws.id, skillsOnly: false, discoveryId: null, doctor: null, accountSelection: null }
  const desktopMachine = { id: desktopId, workspaceId: ws.id, skillsOnly: false, discoveryId: null, doctor: null, accountSelection: null }
  const syncPoll = { since: -1, applied: -1, skillTargets: true, connectionTargets: true, skillFiles: true }
  const preLaptopSync = await deviceSync(db, laptopMachine, syncPoll)
  const preDesktopSync = await deviceSync(db, desktopMachine, syncPoll)

  // Apply migration and verify idempotent re-execution.
  migrate()
  sqlite.exec(migrationSql)

  const postIndexes = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => String(row.name)))
  for (const name of [
    "account_provider_account_idx",
    "device_code_user_id_idx",
    "verification_expires_at_idx",
    "invitation_pending_email_idx",
  ]) {
    assert.ok(postIndexes.has(name), `Missing index after migration: ${name}`)
  }

  // All dead non-instruction automatic=1 rows are deleted; instruction automatic=1 rows and manual overrides remain.
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE automatic = 1 AND item_id IN (SELECT id FROM items WHERE kind <> 'instruction')"),
    0,
  )
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE automatic = 1 AND item_id = ?", optInInstr.id),
    4,
  )
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE automatic = 0 AND item_id = ?", optInSkill.id),
    1,
  )
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE automatic = 0 AND item_id = ?", optInInstr.id),
    1,
  )
  assert.equal(
    countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ?", optInConn.id),
    0,
  )

  // Workspace exclusions/overrides/items and deviceSync outputs are bit-exact identical across the migration.
  const postWs = await getWorkspace(db, "owner", ws.id)
  assert.deepEqual(postWs.items, preWs.items)
  assert.deepEqual(
    postWs.machines.map((m) => ({ id: m.id, exclusions: m.exclusions, overrides: m.overrides })),
    preWs.machines.map((m) => ({ id: m.id, exclusions: m.exclusions, overrides: m.overrides })),
  )
  const postLaptopSync = await deviceSync(db, laptopMachine, syncPoll)
  const postDesktopSync = await deviceSync(db, desktopMachine, syncPoll)
  assert.deepEqual(postLaptopSync.items, preLaptopSync.items)
  assert.deepEqual(postDesktopSync.items, preDesktopSync.items)
})

test("all four auth D1 indexes eliminate scans both un-analyzed and post-ANALYZE", async () => {
  const { db, sqlite, logged } = openLoggedDb()
  const now = Date.now()
  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "invitee", name: "Invitee", email: "invitee@example.org", emailVerified: true },
    { id: "doomed", name: "Doomed", email: "doomed@example.org", emailVerified: true },
  ])
  await db.insert(organization).values({ id: "org_main", name: "Main Org", slug: "main-org", createdAt: new Date(now) })
  await db.insert(invitation).values([
    { id: "inv_live", organizationId: "org_main", email: "invitee@example.org", role: "member", status: "pending", expiresAt: new Date(now + 60_000), createdAt: new Date(now), inviterId: "owner" },
    { id: "inv_expired", organizationId: "org_main", email: "invitee@example.org", role: "member", status: "pending", expiresAt: new Date(now - 60_000), createdAt: new Date(now), inviterId: "owner" },
    { id: "inv_accepted", organizationId: "org_main", email: "invitee@example.org", role: "member", status: "accepted", expiresAt: new Date(now + 60_000), createdAt: new Date(now), inviterId: "owner" },
  ])
  await db.insert(deviceCode).values({
    id: "dc_doomed",
    deviceCode: "dev-doomed",
    userCode: "DOOM1234",
    userId: "doomed",
    expiresAt: new Date(now + 60_000),
    status: "approved",
  })

  async function verifyAllPlans(phase: string) {
    // 1. verification expired sweep
    const verSelectPlan = explain(sqlite, 'SELECT id FROM "verification" WHERE "expires_at" < ?', [now])
    assert.match(verSelectPlan, /SEARCH verification USING (?:COVERING )?INDEX verification_expires_at_idx/, `${phase}: ${verSelectPlan}`)
    assert.doesNotMatch(verSelectPlan, /SCAN verification/, `${phase}: ${verSelectPlan}`)

    const verDeletePlan = explain(sqlite, 'DELETE FROM "verification" WHERE "expires_at" < ?', [now])
    assert.match(verDeletePlan, /SEARCH verification USING (?:COVERING )?INDEX verification_expires_at_idx \(expires_at<\?\)/, `${phase}: ${verDeletePlan}`)
    assert.doesNotMatch(verDeletePlan, /SCAN verification/, `${phase}: ${verDeletePlan}`)

    // 2. account OAuth lookup by (provider_id, account_id)
    const accPlan = explain(sqlite, 'SELECT id, user_id FROM "account" WHERE "provider_id" = ? AND "account_id" = ?', ["github", "gh-100"])
    assert.match(accPlan, /SEARCH account USING INDEX account_providerId_accountId_uidx \(provider_id=\? AND account_id=\?\)/, `${phase}: ${accPlan}`)
    assert.doesNotMatch(accPlan, /SCAN account/, `${phase}: ${accPlan}`)

    // 3. device_code user_id lookup & user deletion FK cascade
    const dcLookupPlan = explain(sqlite, 'SELECT id FROM "device_code" WHERE "user_id" = ?', ["doomed"])
    assert.match(dcLookupPlan, /SEARCH device_code USING (?:COVERING )?INDEX device_code_user_id_idx/, `${phase}: ${dcLookupPlan}`)
    assert.doesNotMatch(dcLookupPlan, /SCAN device_code/, `${phase}: ${dcLookupPlan}`)

    const userDeletePlan = explain(sqlite, 'DELETE FROM "user" WHERE "id" = ?', ["doomed"])
    assert.match(userDeletePlan, /SEARCH device_code USING COVERING INDEX device_code_user_id_idx/, `${phase}: ${userDeletePlan}`)
    assert.doesNotMatch(userDeletePlan, /SCAN device_code/, `${phase}: ${userDeletePlan}`)

    // 4. invitation partial index via real Drizzle organizationDirectory & workspaceIndex queries
    logged.length = 0
    const dir = await organizationDirectory(db, "invitee", "invitee@example.org")
    assert.deepEqual(dir.invitations.map((i) => i.id), ["inv_live"])
    const invQuery = logged.find((q) => q.sql.includes('"invitation"'))
    assert.ok(invQuery, `${phase}: organizationDirectory invitation query missing`)
    const invPlan = explain(sqlite, invQuery.sql, invQuery.params)
    assert.match(invPlan, /SEARCH invitation USING INDEX invitation_pending_email_idx \(email=\? AND expires_at>\?\)/, `${phase}: ${invPlan}`)
    assert.doesNotMatch(invPlan, /SCAN invitation/, `${phase}: ${invPlan}`)
    assert.doesNotMatch(invPlan, /invitation_email_idx/, `${phase}: ${invPlan}`)

    logged.length = 0
    const wsIdx = await workspaceIndex(db, "invitee", "invitee@example.org")
    assert.deepEqual(wsIdx.invitations.map((i) => i.id), ["inv_live"])
    const wsInvQuery = logged.find((q) => q.sql.includes('"invitation"'))
    assert.ok(wsInvQuery, `${phase}: workspaceIndex invitation query missing`)
    const wsInvPlan = explain(sqlite, wsInvQuery.sql, wsInvQuery.params)
    assert.match(wsInvPlan, /SEARCH invitation USING INDEX invitation_pending_email_idx \(email=\? AND expires_at>\?\)/, `${phase}: ${wsInvPlan}`)
    assert.doesNotMatch(wsInvPlan, /SCAN invitation/, `${phase}: ${wsInvPlan}`)
    assert.doesNotMatch(wsInvPlan, /invitation_email_idx/, `${phase}: ${wsInvPlan}`)
  }

  await verifyAllPlans("un-analyzed")

  // Seed realistic skew across all 4 auth tables and run ANALYZE.
  sqlite.exec("BEGIN")
  const insVer = sqlite.prepare("INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, 'v', ?, ?, ?)")
  for (let i = 0; i < 4000; i++) {
    insVer.run(`ver_${i}`, `id_${i}`, i < 50 ? now - 10_000 : now + 600_000, now, now)
  }
  const insAcc = sqlite.prepare("INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, 'owner', ?, ?)")
  for (let i = 0; i < 4000; i++) {
    insAcc.run(`acc_${i}`, `gh-${i}`, i % 2 === 0 ? "github" : "google", now, now)
  }
  const insDc = sqlite.prepare("INSERT INTO device_code (id, device_code, user_code, user_id, expires_at, status) VALUES (?, ?, ?, ?, ?, ?)")
  for (let i = 0; i < 4000; i++) {
    insDc.run(`dc_${i}`, `dev_${i}`, `UC_${i}`, i % 5 === 0 ? "owner" : null, now + 600_000, i % 5 === 0 ? "approved" : "pending")
  }
  const insInv = sqlite.prepare("INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id) VALUES (?, 'org_main', ?, 'member', ?, ?, ?, 'owner')")
  for (let i = 0; i < 4000; i++) {
    // 500 historical accepted invitations + 50 expired pending invitations for invitee@example.org to stress planner selectivity.
    const email = i < 550 ? "invitee@example.org" : `user${i}@example.org`
    const status = i < 500 ? "accepted" : i < 550 ? "pending" : i % 10 === 0 ? "pending" : "accepted"
    const exp = i < 550 ? now - 5_000 : now + 600_000
    insInv.run(`inv_noise_${i}`, email, status, exp, now)
  }
  sqlite.exec("COMMIT")
  sqlite.exec("ANALYZE")

  await verifyAllPlans("post-ANALYZE")

  // Verify user deletion cascades to device_code cleanly.
  await db.delete(user).where(eq(user.id, "doomed"))
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM device_code WHERE user_id = ?", "doomed"), 0)
})

test("scoped skill_choose triggers create automatic rows only for opt-in instructions and preserve target semantics", async () => {
  const { db, sqlite } = openLoggedDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Work")
  const m1 = await pairComputer(db, "owner", ws.id, "Laptop")
  const m2 = await pairComputer(db, "owner", ws.id, "Desktop")
  await db.update(everyplaceMachines).set({ skillTargets: true, connectionTargets: true, skillFiles: true, agentFiles: [] })

  const optInSkill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "private-skill", body: "Skill", machineId: m1.machineId })
  const optInConn = await saveItem(db, "owner", ws.id, { kind: "connection", name: "PrivateConn", body: "https://example.org/mcp", machineId: m1.machineId })
  const optInScript = await saveItem(db, "owner", ws.id, { kind: "script", name: "local.sh", body: "echo hi", machineId: m1.machineId })
  const optInInstr = await saveItem(db, "owner", ws.id, { kind: "instruction", name: "only-m1.md", body: "Use direct reads.", machineId: m1.machineId })

  // Non-instruction opt-in items create zero automatic rows.
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ?", optInSkill.id), 0)
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ?", optInConn.id), 0)
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ?", optInScript.id), 0)

  // Opt-in instruction still auto-excludes all 4 agents on m2 while enabling m1.
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ? AND machine_id = ?", optInInstr.id, m1.machineId), 0)
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ? AND machine_id = ? AND automatic = 1", optInInstr.id, m2.machineId), 4)

  // Pairing a 3rd computer inserts automatic rows ONLY for the opt-in instruction (4 rows), 0 for opt-in skills/connections/scripts.
  const m3 = await pairComputer(db, "owner", ws.id, "Mini")
  await db.update(everyplaceMachines).set({ skillTargets: true, connectionTargets: true, skillFiles: true, agentFiles: [] }).where(eq(everyplaceMachines.id, m3.machineId))
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE machine_id = ?", m3.machineId), 4)
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE machine_id = ? AND item_id = ? AND automatic = 1", m3.machineId, optInInstr.id), 4)

  // Verify the trigger's items lookup seeks the covering items_workspace_targets_idx.
  const triggerPlan = explain(sqlite, "SELECT id FROM items WHERE workspace_id = ? AND kind = 'instruction' AND opt_in", [ws.id])
  assert.match(triggerPlan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, triggerPlan)
  assert.doesNotMatch(triggerPlan, /SCAN items/, triggerPlan)

  // Verify excludedAgents(), overrides, setTargetDefault(), setSkillTarget(), and deviceSync() semantics.
  const wsView = await getWorkspace(db, "owner", ws.id)
  const m3View = wsView.machines.find((m) => m.id === m3.machineId)
  assert.ok(m3View)
  assert.deepEqual(m3View.overrides, [])
  assert.deepEqual(
    m3View.exclusions.filter((e) => e.itemId === optInSkill.id).map((e) => e.agent).sort(),
    ["claude", "codex"],
  )
  assert.deepEqual(
    m3View.exclusions.filter((e) => e.itemId === optInConn.id).map((e) => e.agent).sort(),
    ["claude", "codex"],
  )
  assert.deepEqual(
    m3View.exclusions.filter((e) => e.itemId === optInInstr.id).map((e) => e.agent).sort(),
    ["antigravity", "claude", "codex", "gemini"],
  )

  const syncPoll = { since: -1, applied: -1, skillTargets: true, connectionTargets: true, skillFiles: true }
  const m3Machine = await machineFromToken(db, `Bearer ${m3.token}`)
  const m3SyncInitial = await deviceSync(db, m3Machine, syncPoll)
  assert.deepEqual(m3SyncInitial.items?.map((i) => i.id), [optInScript.id])

  // Enabling an opt-in skill for codex on m3 via override delivers it with only claude disabled.
  await setSkillTarget(db, "owner", ws.id, m3.machineId, { itemId: optInSkill.id, agent: "codex", enabled: true })
  const m3SyncOverride = await deviceSync(db, m3Machine, syncPoll)
  const syncedSkill = m3SyncOverride.items?.find((i) => i.id === optInSkill.id)
  assert.ok(syncedSkill)
  assert.deepEqual(syncedSkill.disabledAgents, ["claude"])
  assert.deepEqual((await getWorkspace(db, "owner", ws.id)).machines.find((m) => m.id === m3.machineId)?.overrides, [
    { itemId: optInSkill.id, agent: "codex" },
  ])

  // Clearing override restores opt-in exclusion without needing any automatic row.
  await setSkillTarget(db, "owner", ws.id, m3.machineId, { itemId: optInSkill.id, agent: "codex", enabled: null })
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM skill_exclusions WHERE item_id = ?", optInSkill.id), 0)
  const m3SyncCleared = await deviceSync(db, m3Machine, syncPoll)
  assert.equal(m3SyncCleared.items?.find((i) => i.id === optInSkill.id), undefined)

  // Setting a targetDefault enables the opt-in skill across all computers cleanly.
  await setTargetDefault(db, "owner", ws.id, { itemIds: [optInSkill.id], agent: "claude", enabled: true })
  const m3SyncDefault = await deviceSync(db, m3Machine, syncPoll)
  assert.deepEqual(m3SyncDefault.items?.find((i) => i.id === optInSkill.id)?.disabledAgents, ["codex"])
})

test("converting an opt-in skill to an instruction keeps paired computers opted out", async () => {
  const { db } = openLoggedDb()
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  const ws = await createWorkspace(db, "owner", "Work")
  const laptop = await pairComputer(db, "owner", ws.id, "Laptop")
  const initial = await saveItem(db, "owner", ws.id, { kind: "instruction", name: "private.md", body: "Private", machineId: laptop.machineId })
  const skill = await saveItem(db, "owner", ws.id, { id: initial.id, version: initial.version, kind: "skill", name: "private", body: "Private" })
  const desktop = await pairComputer(db, "owner", ws.id, "Desktop")
  await saveItem(db, "owner", ws.id, { id: skill.id, version: skill.version, kind: "instruction", name: "private.md", body: "Private" })

  for (const computer of [laptop, desktop]) {
    const machine = await machineFromToken(db, `Bearer ${computer.token}`)
    const sync = await deviceSync(db, machine, { since: -1, applied: -1, skillTargets: true, connectionTargets: true, skillFiles: true })
    assert.deepEqual(sync.items, [])
  }
})
