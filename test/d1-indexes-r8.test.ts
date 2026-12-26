import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { test } from "node:test"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import { user } from "../server/databases/default/auth.ts"
import { bindDevice, createWorkspace, deleteMachine, deviceSyncFromToken, type Db } from "../server/utils/everyplace.ts"
import { sweepExpiredSessions } from "../server/utils/sessions.ts"
import { publicIndex } from "../server/utils/skill-catalog.ts"
import { claimDeliveries, claimDeliveriesFromToken, createWebhook, waitingDeliveries } from "../server/utils/webhooks.ts"
import { pairComputer, seededDb } from "./helpers.ts"
import { eq } from "drizzle-orm"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"

const MIGRATION_DIR = "20261226193102_webhook_public_session_indexes"

type LoggedQuery = { sql: string; params: SQLInputValue[] }

function toSqlParams(params: unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array) {
      return value
    }
    return String(value)
  })
}

function explain(sqlite: DatabaseSync, sql: string, params: SQLInputValue[] = []): string {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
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

function countRows(sqlite: DatabaseSync, table: string): number {
  const row = sqlite.prepare(`SELECT count(*) AS n FROM "${table}"`).get()
  return Number(row?.n ?? 0)
}

test("migration metadata, zero-downtime ordering, idempotency, and upgrade path hold", () => {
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
  const createPos = migrationSql.indexOf("CREATE INDEX IF NOT EXISTS `webhook_deliveries_webhook_pending_idx`")
  const dropPos = migrationSql.indexOf("DROP INDEX IF EXISTS `webhook_deliveries_pending_idx`")
  assert.ok(createPos >= 0, "Expected CREATE INDEX IF NOT EXISTS for webhook_deliveries_webhook_pending_idx")
  assert.ok(dropPos > createPos, "Must create webhook_deliveries_webhook_pending_idx before dropping webhook_deliveries_pending_idx")

  // Upgrade from pre-migration database with populated rows across all affected tables.
  const { db, migrate } = seededDb(MIGRATION_DIR)
  const sqlite = db.$client
  sqlite.exec(`
    INSERT INTO user (id, name, email) VALUES ('u1', 'Owner', 'u1@example.org');
    INSERT INTO workspaces (id, user_id, name, import_profile, created_at) VALUES ('ws1', 'u1', 'Personal', '', 1);
    INSERT INTO machines (id, workspace_id, name, token_hash, last_seen, created_at) VALUES ('mc1', 'ws1', 'Laptop', 'tok_mc1', 1, 1);
    INSERT INTO webhooks (id, workspace_id, name, token_hash, prompt, provider, model, options, project, filters, max_per_hour, max_age_seconds, created_at)
      VALUES ('wh1', 'ws1', 'Hook', 'tok_wh1', 'Run', 'claude', 'claude-sonnet', '{}', '/repo', '[]', 20, 3600, 1);
    INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, machine_id)
      VALUES ('wd1', 'wh1', 100, 'accepted', 'claimed', 'mc1');
    INSERT INTO items (id, workspace_id, kind, name, body, updated_at)
      VALUES ('it1', 'ws1', 'skill', 'notes', '---\nname: notes\ndescription: Notes\n---\nHi', 1);
    INSERT INTO public_skills (item_id, name, discovery, archive, version)
      VALUES ('it1', 'notes', '{"version":1,"metadata":{"description":"Notes","files":["SKILL.md"],"digest":"sha256:abc"}}', zeroblob(4096), 1);
    INSERT INTO session (id, expires_at, token, updated_at, user_id)
      VALUES ('s1', 500, 'st1', 1, 'u1');
    INSERT INTO pairings (code_hash, workspace_id, expires_at, used_at)
      VALUES ('ph1', 'ws1', 500, 400);
  `)
  const preIndexes = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => String(row.name)))
  assert.ok(preIndexes.has("webhook_deliveries_pending_idx"))

  migrate()
  // Idempotent re-execution must succeed cleanly.
  sqlite.exec(migrationSql)

  const postIndexes = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => String(row.name)))
  assert.equal(postIndexes.has("webhook_deliveries_pending_idx"), false)
  for (const name of [
    "webhook_deliveries_webhook_pending_idx",
    "webhook_deliveries_machine_idx",
    "public_skills_discovery_idx",
    "session_expires_at_idx",
    "pairings_expires_at_idx",
    "pairings_used_at_idx",
  ]) {
    assert.ok(postIndexes.has(name), `Missing index after migration: ${name}`)
  }
})

test("all five D1 index groups eliminate full-table and cross-tenant scans both un-analyzed and post-ANALYZE", async () => {
  const { db, sqlite, logged } = openLoggedDb()
  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "other", name: "Other", email: "other@example.org", emailVerified: true },
  ])
  const ws = await createWorkspace(db, "owner", "Personal")
  const otherWs = await createWorkspace(db, "other", "Other")
  const { token, machineId } = await pairComputer(db, "owner", ws.id, "Laptop")
  const { machineId: otherMachineId } = await pairComputer(db, "other", otherWs.id, "OtherBox")
  const hook = await createWebhook(db, "owner", {
    id: ws.id, name: "Hook", prompt: "Handle", provider: "claude", model: "claude-sonnet", options: {}, project: "/repo",
    filters: [], maxPerHour: 20, maxAgeSeconds: 3600,
  })
  const otherHook = await createWebhook(db, "other", {
    id: otherWs.id, name: "OtherHook", prompt: "Handle", provider: "claude", model: "claude-sonnet", options: {}, project: "/repo",
    filters: [], maxPerHour: 20, maxAgeSeconds: 3600,
  })

  const machine = { id: machineId, workspaceId: ws.id, skillsOnly: false }
  const auth = `Bearer ${token}`
  const now = Date.now()

  async function verifyAllPlans(phase: string) {
    // 1a. waitingDeliveries + deviceSyncFromToken
    logged.length = 0
    await db.select({ waiting: waitingDeliveries(db, machine, now) }).from(user)
    const waitingQuery = logged.find((q) => q.sql.includes('"webhook_deliveries"'))
    assert.ok(waitingQuery, `${phase}: waitingDeliveries query missing`)
    const waitingPlan = explain(sqlite, waitingQuery.sql, waitingQuery.params)
    assert.match(waitingPlan, /SEARCH webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, `${phase}: ${waitingPlan}`)
    assert.doesNotMatch(waitingPlan, /SCAN webhook_deliveries/, `${phase}: ${waitingPlan}`)
    assert.doesNotMatch(waitingPlan, /webhook_deliveries_pending_idx/, `${phase}: ${waitingPlan}`)

    logged.length = 0
    await deviceSyncFromToken(db, auth, { applied: 0, since: 0 })
    const syncQuery = logged.find((q) => q.sql.includes('"webhook_deliveries"'))
    assert.ok(syncQuery, `${phase}: deviceSyncFromToken waiting subquery missing`)
    const syncPlan = explain(sqlite, syncQuery.sql, syncQuery.params)
    assert.match(syncPlan, /SEARCH webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, `${phase}: ${syncPlan}`)
    assert.doesNotMatch(syncPlan, /SCAN webhook_deliveries/, `${phase}: ${syncPlan}`)

    // 1b & 1c. claimDeliveries (reset stale claimed + expireQueued + queuedQuery)
    logged.length = 0
    await claimDeliveries(db, machine, { t3: true, claude: true, codex: true }, now)
    const claimQueries = logged.filter((q) => /^(select|update)/i.test(q.sql) && q.sql.includes('"webhook_deliveries"'))
    assert.equal(claimQueries.length, 3, `${phase}: expected 3 webhook_deliveries queries in claimDeliveries`)
    for (const q of claimQueries) {
      const plan = explain(sqlite, q.sql, q.params)
      assert.match(plan, /SEARCH webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, `${phase}: ${plan}`)
      assert.doesNotMatch(plan, /SCAN webhook_deliveries/, `${phase}: ${plan}`)
    }
    const expireQuery = claimQueries.find((q) => q.sql.includes("outcome") && q.sql.includes("max_age_seconds"))
    assert.ok(expireQuery, `${phase}: expireQueued query missing`)
    const expirePlan = explain(sqlite, expireQuery.sql, expireQuery.params)
    assert.match(expirePlan, /SEARCH webhook_deliveries USING COVERING INDEX webhook_deliveries_webhook_pending_idx/, `${phase}: ${expirePlan}`)

    // 1d. claimDeliveriesFromToken
    logged.length = 0
    await claimDeliveriesFromToken(db, auth, { t3: true, claude: true, codex: true }, now)
    const tokenClaimQueries = logged.filter((q) => /^(select|update)/i.test(q.sql) && q.sql.includes('"webhook_deliveries"'))
    assert.equal(tokenClaimQueries.length, 3, `${phase}: expected 3 webhook_deliveries queries in claimDeliveriesFromToken`)
    for (const q of tokenClaimQueries) {
      const plan = explain(sqlite, q.sql, q.params)
      assert.match(plan, /SEARCH webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, `${phase}: ${plan}`)
      assert.doesNotMatch(plan, /SCAN webhook_deliveries/, `${phase}: ${plan}`)
    }

    // 2. publicIndex covering index (zero BLOB overflow reads)
    logged.length = 0
    await publicIndex(db)
    const pubQuery = logged.find((q) => q.sql.includes('"public_skills"'))
    assert.ok(pubQuery, `${phase}: publicIndex query missing`)
    const pubPlan = explain(sqlite, pubQuery.sql, pubQuery.params)
    assert.match(pubPlan, /SCAN public_skills USING COVERING INDEX public_skills_discovery_idx/, `${phase}: ${pubPlan}`)

    // 3. sweepExpiredSessions covering index
    logged.length = 0
    await sweepExpiredSessions(db, now)
    const sessionQuery = logged.find((q) => q.sql.startsWith("delete from \"session\""))
    assert.ok(sessionQuery, `${phase}: sweepExpiredSessions query missing`)
    const sessionPlan = explain(sqlite, sessionQuery.sql, sessionQuery.params)
    assert.match(sessionPlan, /SEARCH session USING COVERING INDEX session_expires_at_idx/, `${phase}: ${sessionPlan}`)
    assert.doesNotMatch(sessionPlan, /SCAN session/, `${phase}: ${sessionPlan}`)

    // 4. bindDevice pairings sweep (uses both covering indexes, zero SCAN pairings)
    logged.length = 0
    await bindDevice(db, "owner", ws.id, `CODE${phase === "un-analyzed" ? "1111" : "2222"}`)
    const pairingsQuery = logged.find((q) => q.sql.startsWith("delete from \"pairings\""))
    assert.ok(pairingsQuery, `${phase}: bindDevice pairings sweep query missing`)
    const pairingsPlan = explain(sqlite, pairingsQuery.sql, pairingsQuery.params)
    assert.match(pairingsPlan, /SEARCH pairings USING COVERING INDEX pairings_used_at_idx/, `${phase}: ${pairingsPlan}`)
    assert.match(pairingsPlan, /SEARCH pairings USING COVERING INDEX pairings_expires_at_idx/, `${phase}: ${pairingsPlan}`)
    assert.doesNotMatch(pairingsPlan, /SCAN pairings/, `${phase}: ${pairingsPlan}`)

    // 5. DELETE FROM machines with PRAGMA foreign_keys = ON
    const deletePlan = explain(sqlite, 'DELETE FROM "machines" WHERE "machines"."id" = ?', [otherMachineId])
    assert.match(deletePlan, /SEARCH webhook_deliveries USING COVERING INDEX webhook_deliveries_machine_idx/, `${phase}: ${deletePlan}`)
    assert.doesNotMatch(deletePlan, /SCAN webhook_deliveries/, `${phase}: ${deletePlan}`)
  }

  await verifyAllPlans("un-analyzed")

  // Seed multi-tenant noise (other workspace's pending deliveries, large public skill blobs, many sessions & pairings) and run ANALYZE.
  sqlite.exec("BEGIN")
  const insDel = sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, machine_id, payload) VALUES (?, ?, ?, 'accepted', ?, ?, '{}')")
  for (let i = 0; i < 4000; i++) {
    const state = i < 1000 ? (i % 2 === 0 ? "queued" : "claimed") : "finished"
    insDel.run(`wd_other_${i}`, otherHook.id, now - 10_000 + i, state, state === "queued" ? null : otherMachineId)
  }
  const insItem = sqlite.prepare("INSERT INTO items (id, workspace_id, kind, name, body, updated_at) VALUES (?, ?, 'skill', ?, 'body', ?)")
  const insPub = sqlite.prepare("INSERT INTO public_skills (item_id, name, discovery, archive, version) VALUES (?, ?, ?, ?, 1)")
  const archive = Buffer.alloc(64 * 1024, 65)
  for (let i = 0; i < 30; i++) {
    insItem.run(`it_pub_${i}`, ws.id, `pub-skill-${i}`, now)
    insPub.run(`it_pub_${i}`, `pub-skill-${i}`, JSON.stringify({ version: 1, metadata: { description: `Desc ${i}`, files: ["SKILL.md"], digest: `sha256:${String(i).padStart(64, "0")}` } }), archive)
  }
  const insSess = sqlite.prepare("INSERT INTO session (id, expires_at, token, updated_at, user_id) VALUES (?, ?, ?, ?, 'owner')")
  for (let i = 0; i < 2000; i++) {
    insSess.run(`sess_${i}`, i < 50 ? now - 1000 : now + 60_000, `st_${i}`, now)
  }
  const insPair = sqlite.prepare("INSERT INTO pairings (code_hash, workspace_id, expires_at, used_at) VALUES (?, ?, ?, ?)")
  for (let i = 0; i < 2000; i++) {
    insPair.run(`pair_${i}`, ws.id, i < 20 ? now - 1000 : now + 60_000, i >= 20 && i < 40 ? now - 500 : null)
  }
  sqlite.exec("COMMIT")
  sqlite.exec("ANALYZE")

  await verifyAllPlans("post-ANALYZE")

  // Verify functional behavior under multi-tenant data:
  // 1. Other workspace's 1000 pending deliveries do not leak into owner's waitingDeliveries or claimDeliveries.
  const [waitRow] = await db.select({ waiting: waitingDeliveries(db, machine, now) }).from(user)
  assert.equal(Number(waitRow?.waiting ?? 0), 0)
  const emptyClaim = await claimDeliveries(db, machine, { t3: true, claude: true, codex: true }, now)
  assert.deepEqual(emptyClaim.deliveries, [])

  // 2. Owner's queued delivery is claimed and expired deliveries in owner's workspace are expired without touching otherWs.
  sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, payload) VALUES (?, ?, ?, 'accepted', 'queued', '{}')")
    .run("wd_owner_expired", hook.id, now - 7_200_000)
  sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, payload) VALUES (?, ?, ?, 'accepted', 'queued', '{}')")
    .run("wd_owner_live", hook.id, now - 1000)
  const claimed = await claimDeliveries(db, machine, { t3: true, claude: true, codex: true }, now)
  assert.deepEqual(claimed.deliveries.map((d) => d.id), ["wd_owner_live"])
  const expiredRow = sqlite.prepare("SELECT outcome, state FROM webhook_deliveries WHERE id = 'wd_owner_expired'").get()
  assert.equal(expiredRow?.outcome, "expired")
  assert.equal(expiredRow?.state, null)
  const otherQueuedCount = Number(sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE webhook_id = ? AND state = 'queued'").get(otherHook.id)?.n ?? 0)
  assert.equal(otherQueuedCount, 500)

  // 3. publicIndex returns all 30 skills from covering index.
  const entries = await publicIndex(db)
  assert.equal(entries.length, 30)

  // 4. bindDevice swept both expired (20) and used (20) pairings while keeping all 1960 live ones (+ newly bound).
  const remainingUsedOrExpired = Number(sqlite.prepare("SELECT count(*) AS n FROM pairings WHERE used_at IS NOT NULL OR expires_at <= ?").get(now)?.n ?? 0)
  assert.equal(remainingUsedOrExpired, 0)
  assert.ok(countRows(sqlite, "pairings") >= 1960)

  // 5. Deleting otherMachine clears webhook_deliveries.machine_id via FK ON DELETE SET NULL.
  await deleteMachine(db, eq(everyplaceMachines.id, otherMachineId))
  const danglingMachineRefs = Number(sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE machine_id = ?").get(otherMachineId)?.n ?? 0)
  assert.equal(danglingMachineRefs, 0)
})
