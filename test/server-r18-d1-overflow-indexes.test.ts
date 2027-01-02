import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { readdirSync, readFileSync } from "node:fs"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { drizzle } from "drizzle-orm/node-sqlite"
import * as v from "valibot"
import { invitation, organization, user } from "../server/databases/default/auth.ts"
import {
  everyplaceItems,
  skillGrants,
  skillReleases,
  webhookDeliveries,
} from "../server/databases/default/everyplace.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import {
  createWorkspace,
  deviceSync,
  deviceSyncFromToken,
  getWorkspaceSummary,
  getWorkspaceWithInventory,
  listWorkspacesWithLogoTags,
  machineFromToken,
  removeMachine,
  saveItem,
  updateWorkspace,
  workspaceLogoUrl,
  type Db,
} from "../server/utils/everyplace.ts"
import { deviceLimitationsResponse, fleetLimitationsResponse, saveLimitations } from "../server/utils/limitations.ts"
import { workspaceIndex } from "../server/utils/organizations.ts"
import { organizationSkills, skillLibrary } from "../server/utils/skill-library.ts"
import { createTask, TaskBody } from "../server/utils/tasks.ts"
import { saveUsage, workspaceUsageResponse } from "../server/utils/usage.ts"
import {
  CLAIM_LEASE_MS,
  claimDeliveries,
  claimDeliveriesFromToken,
  createWebhook,
  setWebhookEnabled,
  waitingDeliveries,
  WebhookBody,
} from "../server/utils/webhooks.ts"
import { pairComputer, seededDb } from "./helpers.ts"

const MIGRATION_ROOT = new URL("../server/databases/default/migrations/", import.meta.url)
const MIGRATION_SUFFIX = "_d1_covering_indexes_overflow_trap"

const PNG_1_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
)
const PNG_2_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)
const LARGE_PNG_1 = `data:image/png;base64,${Buffer.concat([PNG_1_BYTES, Buffer.alloc(32_000, 0x41)]).toString("base64")}`
const LARGE_PNG_2 = `data:image/png;base64,${Buffer.concat([PNG_2_BYTES, Buffer.alloc(32_000, 0x42)]).toString("base64")}`

type LoggedQuery = { sql: string; params: SQLInputValue[] }

function isSqlValue(value: unknown): value is SQLInputValue {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array
}

function toSqlParams(params: readonly unknown[]): SQLInputValue[] {
  return params.map((value) => {
    if (typeof value === "boolean") return value ? 1 : 0
    if (isSqlValue(value)) return value
    return String(value)
  })
}

function explain(sqlite: DatabaseSync, sqlText: string, params: readonly SQLInputValue[] = []): string {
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

function findR18Migration(): string {
  const dirs = readdirSync(MIGRATION_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const found = dirs.find((name) => name.endsWith(MIGRATION_SUFFIX))
  assert.ok(found, `Expected *${MIGRATION_SUFFIX} migration directory`)
  return found
}

function indexColumns(sqlite: DatabaseSync, indexName: string): string[] {
  return sqlite.prepare(`PRAGMA index_info("${indexName}")`).all().map((row) => String(row.name))
}

function countQuery(sqlite: DatabaseSync, sqlText: string, ...params: SQLInputValue[]): number {
  const row = sqlite.prepare(sqlText).get(...params)
  return Number(row?.n ?? 0)
}

test("r18 migration manifest, upgrade path, index schemas, and idempotency hold cleanly", async () => {
  const migrationDir = findR18Migration()
  const dirs = readdirSync(MIGRATION_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const manifestRaw: unknown = JSON.parse(readFileSync(new URL("d1-migrations.json", MIGRATION_ROOT), "utf8"))
  assert.ok(manifestRaw && typeof manifestRaw === "object" && !Array.isArray(manifestRaw))
  const manifest = Object.entries(manifestRaw)
  assert.deepEqual(manifest.map(([dir]) => dir), dirs)
  manifest.forEach(([, filename], index) => {
    assert.equal(typeof filename, "string")
    assert.ok(String(filename).startsWith(`${String(index).padStart(4, "0")}_`), `Unexpected prefix at ${index}: ${String(filename)}`)
  })

  const migrationSql = readFileSync(new URL(`${migrationDir}/migration.sql`, MIGRATION_ROOT), "utf8")
  for (const dropName of ["items_workspace_targets_idx", "webhook_deliveries_webhook_pending_idx"]) {
    assert.ok(migrationSql.includes(`DROP INDEX IF EXISTS \`${dropName}\``), `Missing DROP INDEX IF EXISTS for ${dropName}`)
  }
  for (const idxName of [
    "items_workspace_targets_idx",
    "webhooks_workspace_dispatch_idx",
    "webhook_deliveries_webhook_pending_idx",
    "skill_releases_meta_idx",
    "usage_days_machine_day_updated_idx",
    "limitation_days_machine_day_updated_idx",
    "workspaces_user_list_idx",
    "invitation_inviter_id_idx",
  ]) {
    assert.ok(migrationSql.includes(`CREATE INDEX IF NOT EXISTS \`${idxName}\``), `Missing CREATE INDEX IF NOT EXISTS for ${idxName}`)
  }

  // Upgrade from a pre-R18 DB with existing rows across all affected tables.
  const { db, migrate } = seededDb(migrationDir)
  const sqlite = db.$client
  const now = Date.parse("2026-12-20T12:00:00Z")
  await db.insert(user).values({ id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true })
  await db.insert(organization).values({ id: "org_up", name: "OrgUp", slug: "org-up", createdAt: new Date(now) })
  await db.insert(invitation).values({
    id: "inv_up",
    organizationId: "org_up",
    email: "guest@example.org",
    role: "member",
    status: "pending",
    expiresAt: new Date(now + 60_000),
    createdAt: new Date(now),
    inviterId: "owner",
  })
  const ws = await createWorkspace(db, "owner", "Personal")
  await updateWorkspace(db, "owner", ws.id, { logo: LARGE_PNG_1 })
  const box = await pairComputer(db, "owner", ws.id, "Laptop")
  const item = await saveItem(db, "owner", ws.id, { kind: "skill", name: "s1", body: "Body" })
  await db.insert(skillReleases).values({
    itemId: item.id,
    version: 1,
    name: "s1",
    body: "Release body",
    files: { "a.md": "hello" },
    digest: "sha256:abc",
    publisher: "owner@example.org",
    createdAt: now,
  })
  await createWebhook(db, "owner", v.parse(WebhookBody, {
    id: ws.id,
    name: "Hook",
    prompt: "Run checks.",
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: box.machineId,
  }))
  await saveUsage(db, box.machineId, { day: "2026-12-20", updatedAt: now, rows: [] }, now)
  await saveLimitations(db, box.machineId, { day: "2026-12-20", updatedAt: now, limitations: { version: 1, rows: [] } }, now)

  // Verify pre-R18 index widths before applying migration.
  assert.equal(indexColumns(sqlite, "items_workspace_targets_idx").length, 6)
  assert.equal(indexColumns(sqlite, "webhook_deliveries_webhook_pending_idx").length, 3)

  migrate()
  // Re-executing migration.sql must be 100% idempotent.
  sqlite.exec(migrationSql)

  assert.deepEqual(indexColumns(sqlite, "items_workspace_targets_idx"), [
    "workspace_id", "kind", "name", "id", "opt_in", "target_defaults", "version", "updated_at", "following", "grant_id", "digest",
  ])
  assert.deepEqual(indexColumns(sqlite, "webhooks_workspace_dispatch_idx"), [
    "workspace_id", "enabled", "machine_id", "any_computer", "next_run_at", "id", "provider", "schedule", "row_version", "project", "worktree_base", "options",
  ])
  assert.deepEqual(indexColumns(sqlite, "webhook_deliveries_webhook_pending_idx"), [
    "webhook_id", "state", "at", "claimed_at",
  ])
  assert.deepEqual(indexColumns(sqlite, "skill_releases_meta_idx"), [
    "item_id", "version", "created_at", "digest", "publisher",
  ])
  assert.deepEqual(indexColumns(sqlite, "usage_days_machine_day_updated_idx"), [
    "machine_id", "day", "updated_at",
  ])
  assert.deepEqual(indexColumns(sqlite, "limitation_days_machine_day_updated_idx"), [
    "machine_id", "day", "updated_at",
  ])
  assert.deepEqual(indexColumns(sqlite, "workspaces_user_list_idx"), [
    "user_id", "created_at", "name", "id", "import_profile", "agent_access", "agent_usage_access", "revision", "primary_machine_id", "logo_tag",
  ])
  assert.deepEqual(indexColumns(sqlite, "invitation_inviter_id_idx"), ["inviter_id"])
})

test("all 7 covering/FK indexes produce USING COVERING INDEX plans both un-analyzed and post-ANALYZE", async () => {
  const { db, sqlite, logged } = openLoggedDb()
  const now = Date.parse("2026-12-20T12:00:00Z")
  const day = "2026-12-20"

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "sender", name: "Sender", email: "sender@example.org", emailVerified: true },
    { id: "doomed", name: "Doomed", email: "doomed@example.org", emailVerified: true },
  ])
  await db.insert(organization).values({ id: "org_1", name: "Org", slug: "org-one", createdAt: new Date(now) })
  const ws = await createWorkspace(db, "owner", "Personal")
  const senderWs = await createWorkspace(db, "sender", "Sender")
  const orgWsId = "org_1"
  await setAgentAccess(db, "owner", ws.id, "publish")
  await updateWorkspace(db, "owner", ws.id, { logo: LARGE_PNG_1 })

  const box = await pairComputer(db, "owner", ws.id, "Laptop")
  const auth = `Bearer ${box.token}`
  const machine = await machineFromToken(db, auth)

  // Seed skills with both NULL and non-NULL digest/grant_id, plus a connection and an instruction.
  const localSkill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "local-skill", body: "X".repeat(20_000) })
  const releasedSkill = await saveItem(db, "owner", ws.id, { kind: "skill", name: "released-skill", body: "Y".repeat(20_000) })
  await db.update(everyplaceItems).set({ digest: "sha256:v1", files: {}, publisher: "owner@example.org" }).where(eq(everyplaceItems.id, releasedSkill.id))
  for (let vNum = 2; vNum <= 10; vNum++) {
    await db.insert(skillReleases).values({
      itemId: releasedSkill.id,
      version: vNum,
      name: "released-skill",
      body: "R".repeat(16_000),
      files: { "extra.txt": "F".repeat(8_000) },
      digest: `sha256:v${vNum}`,
      publisher: "owner@example.org",
      createdAt: now + vNum * 1000,
    })
  }
  const upstreamSkill = await saveItem(db, "sender", senderWs.id, { kind: "skill", name: "shared-up", body: "U".repeat(8_000) })
  await db.update(everyplaceItems).set({ digest: "sha256:up1", version: 3, files: {}, publisher: "sender@example.org" }).where(eq(everyplaceItems.id, upstreamSkill.id))
  await db.insert(skillGrants).values({ id: "gr_1", itemId: upstreamSkill.id, email: "owner@example.org", role: "read" })
  await db.insert(everyplaceItems).values({
    id: "it_shared_copy",
    workspaceId: ws.id,
    kind: "skill",
    name: "shared-up",
    body: "",
    grantId: "gr_1",
    following: true,
    version: 2,
    updatedAt: now,
  })
  await saveItem(db, "owner", ws.id, { kind: "connection", name: "Docs", body: "https://docs.example.org/mcp" })
  await saveItem(db, "owner", ws.id, { kind: "instruction", name: "rules.md", body: "Be brief." })
  await saveItem(db, orgWsId, orgWsId, { kind: "skill", name: "org-skill", body: "O".repeat(12_000) })

  // Seed webhook + scheduled task + queued & claimed deliveries.
  const hook = await createWebhook(db, "owner", v.parse(WebhookBody, {
    id: ws.id,
    name: "Big Hook",
    prompt: "P".repeat(20_000),
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    machineId: box.machineId,
  }))
  await createTask(db, "owner", v.parse(TaskBody, {
    id: ws.id,
    name: "Big Task",
    prompt: "T".repeat(20_000),
    provider: "claudeAgent",
    model: "claude-sonnet-5-5",
    project: "everyplace",
    schedule: { every: "hour", timeZone: "UTC" },
  }), now)
  await db.insert(webhookDeliveries).values([
    { id: "wd_q1", webhookId: hook.id, at: now - 5_000, outcome: "accepted", state: "queued", payload: "B".repeat(20_000) },
    { id: "wd_c1", webhookId: hook.id, at: now - 60_000, outcome: "accepted", state: "claimed", machineId: box.machineId, claimedAt: now - 1_000, payload: "C".repeat(20_000) },
  ])

  // Seed usage_days and limitation_days.
  await saveUsage(db, box.machineId, {
    day,
    updatedAt: now,
    rows: [{ kind: "tool", name: "Bash", server: "", calls: 10, errors: 0, timed: 5, durationMs: 200 }],
  }, now)
  await saveLimitations(db, box.machineId, {
    day,
    updatedAt: now,
    limitations: { version: 1, rows: [{ server: "github", tool: "search", feedback_type: "issue", reports: 3, completed: 1, blocked: 2 }] },
  }, now)

  // Seed invitations for FK cascade check.
  await db.insert(invitation).values({
    id: "inv_doomed",
    organizationId: "org_1",
    email: "invitee@example.org",
    role: "member",
    status: "pending",
    expiresAt: new Date(now + 60_000),
    createdAt: new Date(now),
    inviterId: "doomed",
  })

  const usage200 = await workspaceUsageResponse(db, "owner", ws.id, { days: 7 }, null, now)
  assert.equal(usage200.status, 200)
  const fleetLim200 = await fleetLimitationsResponse(db, "owner", ws.id, { days: 7 }, "console", null, now)
  assert.equal(fleetLim200.status, 200)
  const devLim200 = await deviceLimitationsResponse(db, auth, { days: 7 }, null, now)
  assert.equal(devLim200.status, 200)

  async function verifyAllPlans(phase: string, expectedPersonalSkills: number) {
    // 1a. getWorkspaceSummary -> COVERING INDEX items_workspace_targets_idx
    logged.length = 0
    const summary = await getWorkspaceSummary(db, "owner", ws.id)
    assert.ok(summary.items && summary.items.length >= 4)
    const summaryItemsQ = logged.find((q) => q.sql.includes('from "items"'))
    assert.ok(summaryItemsQ, `${phase}: missing getWorkspaceSummary items query`)
    const summaryPlan = explain(sqlite, summaryItemsQ.sql, summaryItemsQ.params)
    assert.match(summaryPlan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, `${phase} getWorkspaceSummary: ${summaryPlan}`)
    assert.doesNotMatch(summaryPlan, /TEMP B-TREE/, `${phase} getWorkspaceSummary: ${summaryPlan}`)

    // 1b. agentLibrary.list (content & connections) -> COVERING INDEX items_workspace_targets_idx
    const agentLib = agentLibrary(db, "owner", "codex")
    for (const kind of ["content", "connections"] as const) {
      logged.length = 0
      const list = await agentLib.list(ws.id, kind)
      assert.ok(list.length > 0)
      const q = logged.find((entry) => entry.sql.includes('from "items"'))
      assert.ok(q, `${phase}: missing agentLibrary.list(${kind}) query`)
      const plan = explain(sqlite, q.sql, q.params)
      assert.match(plan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, `${phase} agentLibrary.list(${kind}): ${plan}`)
    }

    // 1c. skillLibrary.list (personal & org) -> COVERING INDEX items_workspace_targets_idx
    logged.length = 0
    const personalSkills = await (await skillLibrary(db, "owner", ws.id)).list()
    assert.equal(personalSkills.skills.length, expectedPersonalSkills)
    const personalQ = logged.find((q) => q.sql.includes('from "items"') && q.sql.includes('"skill_grants"'))
    assert.ok(personalQ, `${phase}: missing personal skillLibrary.list query`)
    const personalPlan = explain(sqlite, personalQ.sql, personalQ.params)
    assert.match(personalPlan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, `${phase} personal skillLibrary.list: ${personalPlan}`)

    logged.length = 0
    const orgSkills = await organizationSkills(db, "owner", orgWsId, "owner@example.org", true, { action: "list" })
    assert.ok("skills" in orgSkills && orgSkills.skills.length === 1)
    const orgQ = logged.find((q) => q.sql.includes('from "items"') && q.sql.includes('"skill_grants"'))
    assert.ok(orgQ, `${phase}: missing org skillLibrary.list query`)
    const orgPlan = explain(sqlite, orgQ.sql, orgQ.params)
    assert.match(orgPlan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, `${phase} org skillLibrary.list: ${orgPlan}`)

    // 1d. Existing itemTargetRows (held deviceSync) & workspaceItemTargetsQuery (delta poll) STILL use COVERING INDEX items_workspace_targets_idx
    logged.length = 0
    await deviceSync(db, machine, { since: 1, applied: 1, holdsItems: true, skillFiles: true, skillTargets: true, connectionTargets: true })
    const itemTargetsQ = logged.find((q) => q.sql.includes('from "items"') && q.sql.includes('"opt_in"') && !q.sql.includes('"body"'))
    assert.ok(itemTargetsQ, `${phase}: missing itemTargetRows query`)
    const itemTargetsPlan = explain(sqlite, itemTargetsQ.sql, itemTargetsQ.params)
    assert.match(itemTargetsPlan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, `${phase} itemTargetRows: ${itemTargetsPlan}`)
    assert.doesNotMatch(itemTargetsPlan, /TEMP B-TREE/, `${phase} itemTargetRows: ${itemTargetsPlan}`)

    logged.length = 0
    await getWorkspaceWithInventory(db, "owner", ws.id, null, "1")
    const wsTargetsQ = logged.find((q) => q.sql.includes('from "items"') && q.sql.includes('"opt_in"') && !q.sql.includes('"body"'))
    assert.ok(wsTargetsQ, `${phase}: missing workspaceItemTargetsQuery`)
    const wsTargetsPlan = explain(sqlite, wsTargetsQ.sql, wsTargetsQ.params)
    assert.match(wsTargetsPlan, /SEARCH items USING COVERING INDEX items_workspace_targets_idx/, `${phase} workspaceItemTargetsQuery: ${wsTargetsPlan}`)
    assert.doesNotMatch(wsTargetsPlan, /TEMP B-TREE/, `${phase} workspaceItemTargetsQuery: ${wsTargetsPlan}`)

    // 2 & 3a. waitingDeliveries & waitingDeliveriesForRow -> COVERING INDEX on BOTH webhooks_workspace_dispatch_idx AND webhook_deliveries_webhook_pending_idx
    logged.length = 0
    await db.select({ waiting: waitingDeliveries(db, machine, now) }).from(user).where(eq(user.id, "owner"))
    const waitQ = logged.find((q) => q.sql.includes('"webhook_deliveries"'))
    assert.ok(waitQ, `${phase}: missing waitingDeliveries query`)
    const waitPlan = explain(sqlite, waitQ.sql, waitQ.params)
    assert.match(waitPlan, /SEARCH webhooks USING COVERING INDEX webhooks_workspace_dispatch_idx/, `${phase} waitingDeliveries webhooks: ${waitPlan}`)
    assert.match(waitPlan, /SEARCH webhook_deliveries USING COVERING INDEX webhook_deliveries_webhook_pending_idx/, `${phase} waitingDeliveries deliveries: ${waitPlan}`)

    logged.length = 0
    await deviceSyncFromToken(db, auth, { applied: summary.revision, since: summary.revision })
    const rowWaitQ = logged.find((q) => q.sql.includes('"webhook_deliveries"') && q.sql.includes('update "machines"'))
    assert.ok(rowWaitQ, `${phase}: missing waitingDeliveriesForRow query`)
    const rowWaitPlan = explain(sqlite, rowWaitQ.sql, rowWaitQ.params)
    assert.match(rowWaitPlan, /SEARCH webhooks USING COVERING INDEX webhooks_workspace_dispatch_idx/, `${phase} waitingDeliveriesForRow webhooks: ${rowWaitPlan}`)
    assert.match(rowWaitPlan, /SEARCH webhook_deliveries USING COVERING INDEX webhook_deliveries_webhook_pending_idx/, `${phase} waitingDeliveriesForRow deliveries: ${rowWaitPlan}`)

    // 2 & 3b. claimDeliveries & claimDeliveriesFromToken -> hooks query COVERING INDEX webhooks_workspace_dispatch_idx; queuedQuery uses webhook_deliveries_webhook_pending_idx without TEMP B-TREE
    logged.length = 0
    await claimDeliveries(db, machine, { t3: true, claude: true, codex: true }, now, 0)
    const claimHooksQ = logged.find((q) => q.sql.includes('from "webhooks"') && q.sql.includes('"provider"') && !q.sql.includes('"prompt"'))
    assert.ok(claimHooksQ, `${phase}: missing claimDeliveries hooks query`)
    const claimHooksPlan = explain(sqlite, claimHooksQ.sql, claimHooksQ.params)
    assert.match(claimHooksPlan, /SEARCH webhooks USING COVERING INDEX webhooks_workspace_dispatch_idx/, `${phase} claimDeliveries hooks: ${claimHooksPlan}`)

    const queuedQ = logged.find((q) => q.sql.includes('from "webhook_deliveries"') && q.sql.includes("json_each"))
    assert.ok(queuedQ, `${phase}: missing claimDeliveries queuedQuery`)
    const queuedPlan = explain(sqlite, queuedQ.sql, queuedQ.params)
    assert.match(queuedPlan, /SEARCH webhook_deliveries USING INDEX webhook_deliveries_webhook_pending_idx/, `${phase} claimDeliveries queuedQuery: ${queuedPlan}`)
    assert.doesNotMatch(queuedPlan, /SCAN webhook_deliveries/, `${phase} claimDeliveries queuedQuery: ${queuedPlan}`)

    const leaseReleaseQ = logged.find((q) => q.sql.includes('update "webhook_deliveries"') && q.sql.includes('"claimed_at" <'))
    assert.ok(leaseReleaseQ, `${phase}: missing claimDeliveries lease release query`)
    const leaseReleasePlan = explain(sqlite, leaseReleaseQ.sql, leaseReleaseQ.params)
    assert.match(leaseReleasePlan, /SEARCH webhook_deliveries USING (?:COVERING )?INDEX webhook_deliveries_webhook_pending_idx/, `${phase} lease release: ${leaseReleasePlan}`)

    logged.length = 0
    await claimDeliveriesFromToken(db, auth, { t3: true, claude: true, codex: true }, now, 0)
    const tokenHooksQ = logged.find((q) => q.sql.includes('from "webhooks"') && q.sql.includes('"provider"') && !q.sql.includes('"prompt"'))
    assert.ok(tokenHooksQ, `${phase}: missing claimDeliveriesFromToken hooks query`)
    const tokenHooksPlan = explain(sqlite, tokenHooksQ.sql, tokenHooksQ.params)
    assert.match(tokenHooksPlan, /SEARCH webhooks USING COVERING INDEX webhooks_workspace_dispatch_idx/, `${phase} claimDeliveriesFromToken hooks: ${tokenHooksPlan}`)

    // 4. skill_releases readVersions -> COVERING INDEX skill_releases_meta_idx with zero TEMP B-TREE
    logged.length = 0
    const details = await (await skillLibrary(db, "owner", ws.id)).show(releasedSkill.id)
    assert.equal(details.history.length, 10)
    const versionsQ = logged.find((q) => q.sql.includes('from "skill_releases"') && q.sql.includes("order by"))
    assert.ok(versionsQ, `${phase}: missing skill_releases readVersions query`)
    const versionsPlan = explain(sqlite, versionsQ.sql, versionsQ.params)
    assert.match(versionsPlan, /SEARCH skill_releases USING COVERING INDEX skill_releases_meta_idx/, `${phase} readVersions: ${versionsPlan}`)
    assert.doesNotMatch(versionsPlan, /TEMP B-TREE/, `${phase} readVersions: ${versionsPlan}`)

    // 5a. usageMetaQuery -> COVERING INDEX usage_days_machine_day_updated_idx
    logged.length = 0
    const usage304 = await workspaceUsageResponse(db, "owner", ws.id, { days: 7 }, usage200.etag, now)
    assert.equal(usage304.status, 304)
    const usageMetaQ = logged.find((q) => q.sql.includes('from "usage_days"') && q.sql.includes("max("))
    assert.ok(usageMetaQ, `${phase}: missing usageMetaQuery`)
    const usageMetaPlan = explain(sqlite, usageMetaQ.sql, usageMetaQ.params)
    assert.match(usageMetaPlan, /SEARCH usage_days USING COVERING INDEX usage_days_machine_day_updated_idx/, `${phase} usageMetaQuery: ${usageMetaPlan}`)

    // 5b. limitationMetaQuery (fleet & device) -> COVERING INDEX limitation_days_machine_day_updated_idx
    logged.length = 0
    const fleetLim304 = await fleetLimitationsResponse(db, "owner", ws.id, { days: 7 }, "console", fleetLim200.etag, now)
    assert.equal(fleetLim304.status, 304)
    const limMetaQ = logged.find((q) => q.sql.includes('from "limitation_days"') && q.sql.includes("max("))
    assert.ok(limMetaQ, `${phase}: missing fleet limitationMetaQuery`)
    const limMetaPlan = explain(sqlite, limMetaQ.sql, limMetaQ.params)
    assert.match(limMetaPlan, /SEARCH limitation_days USING COVERING INDEX limitation_days_machine_day_updated_idx/, `${phase} fleet limitationMetaQuery: ${limMetaPlan}`)

    logged.length = 0
    const devLim304 = await deviceLimitationsResponse(db, auth, { days: 7 }, devLim200.etag, now)
    assert.equal(devLim304.status, 304)
    const devLimMetaQ = logged.find((q) => q.sql.includes('"limitation_days"') && q.sql.includes("max("))
    assert.ok(devLimMetaQ, `${phase}: missing device limitationMetaQuery`)
    const devLimMetaPlan = explain(sqlite, devLimMetaQ.sql, devLimMetaQ.params)
    assert.match(devLimMetaPlan, /SEARCH (?:limitation_days|ld) USING COVERING INDEX limitation_days_machine_day_updated_idx/, `${phase} device limitationMetaQuery: ${devLimMetaPlan}`)

    // 6. listWorkspacesWithLogoTags -> outer COVERING INDEX workspaces_user_list_idx with zero TEMP B-TREE
    logged.length = 0
    const wsRows = await listWorkspacesWithLogoTags(db, "owner")
    assert.ok(wsRows.length >= 1)
    const wsListQ = logged.find((q) => q.sql.includes('from "workspaces"'))
    assert.ok(wsListQ, `${phase}: missing listWorkspacesWithLogoTags query`)
    const wsListPlan = explain(sqlite, wsListQ.sql, wsListQ.params)
    assert.match(wsListPlan, /SEARCH workspaces USING COVERING INDEX workspaces_user_list_idx \(user_id=\?\)/, `${phase} listWorkspacesWithLogoTags: ${wsListPlan}`)
    assert.match(wsListPlan, /CORRELATED SCALAR SUBQUERY/, `${phase} listWorkspacesWithLogoTags subquery: ${wsListPlan}`)
    assert.match(wsListPlan, /SEARCH w2 USING INDEX sqlite_autoindex_workspaces_1 \(id=\?\)/, `${phase} listWorkspacesWithLogoTags PK lookup: ${wsListPlan}`)
    assert.doesNotMatch(wsListPlan, /TEMP B-TREE/, `${phase} listWorkspacesWithLogoTags: ${wsListPlan}`)

    // 7. DELETE FROM user -> SEARCH invitation USING COVERING INDEX invitation_inviter_id_idx
    const deleteUserPlan = explain(sqlite, 'DELETE FROM "user" WHERE "id" = ?', ["doomed"])
    assert.match(deleteUserPlan, /SEARCH invitation USING COVERING INDEX invitation_inviter_id_idx \(inviter_id=\?\)/, `${phase} DELETE user: ${deleteUserPlan}`)
    assert.doesNotMatch(deleteUserPlan, /SCAN invitation/, `${phase} DELETE user: ${deleteUserPlan}`)
  }

  await verifyAllPlans("un-analyzed", 3)

  // Seed realistic multi-tenant skew across all 7 tables and run ANALYZE to ensure SQLite keeps every covering plan.
  sqlite.exec("BEGIN")
  const insOtherWs = sqlite.prepare("INSERT INTO workspaces (id, user_id, name, import_profile, created_at) VALUES (?, 'sender', ?, ?, ?)")
  const insOtherHook = sqlite.prepare(`
    INSERT INTO webhooks (id, workspace_id, name, token_hash, enabled, prompt, provider, model, options, project, machine_id, any_computer, filters, max_per_hour, max_age_seconds, created_at, schedule, next_run_at)
    VALUES (?, ?, ?, ?, 1, 'P', 'claudeAgent', 'claude-sonnet-5-5', '{}', 'p', NULL, 1, '[]', 20, 3600, ?, '{"every":"hour","timeZone":"UTC"}', ?)
  `)
  const insOtherDel = sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, payload) VALUES (?, ?, ?, 'accepted', 'queued', '{}')")
  for (let w = 0; w < 25; w++) {
    const otherWsId = `ws_other_${w}`
    insOtherWs.run(otherWsId, `Other ${w}`, otherWsId, now + w)
    for (let h = 0; h < 6; h++) {
      const otherWhId = `wh_other_${w}_${h}`
      insOtherHook.run(otherWhId, otherWsId, `OH${h}`, `oth_${w}_${h}`, now + h, now + 3_600_000)
      insOtherDel.run(`wd_other_${w}_${h}`, otherWhId, now - 1000)
    }
  }
  const insItem = sqlite.prepare("INSERT INTO items (id, workspace_id, kind, name, body, updated_at) VALUES (?, ?, 'skill', ?, ?, ?)")
  for (let i = 0; i < 60; i++) {
    insItem.run(`it_skew_${i}`, ws.id, `skew-${String(i).padStart(3, "0")}`, "S".repeat(8_000), now + i)
  }
  const insHook = sqlite.prepare(`
    INSERT INTO webhooks (id, workspace_id, name, token_hash, enabled, prompt, provider, model, options, project, machine_id, any_computer, filters, max_per_hour, max_age_seconds, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'claudeAgent', 'claude-sonnet-5-5', '{}', 'p', ?, ?, '[]', 20, 3600, ?)
  `)
  for (let i = 0; i < 30; i++) {
    insHook.run(`wh_skew_${i}`, ws.id, `H${i}`, `th_${i}`, i % 3 === 0 ? 0 : 1, "P".repeat(8_000), i % 2 === 0 ? box.machineId : null, i % 2 === 0 ? 0 : 1, now + i)
  }
  const insDel = sqlite.prepare("INSERT INTO webhook_deliveries (id, webhook_id, at, outcome, state, payload) VALUES (?, ?, ?, 'accepted', 'finished', ?)")
  for (let i = 0; i < 200; i++) {
    insDel.run(`wd_hist_${i}`, hook.id, now - 100_000 - i * 1000, "D".repeat(1_000))
  }
  const insInv = sqlite.prepare("INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id) VALUES (?, 'org_1', ?, 'member', 'pending', ?, ?, ?)")
  for (let i = 0; i < 500; i++) {
    insInv.run(`inv_skew_${i}`, `u${i}@example.org`, now + 60_000, now, i % 2 === 0 ? "owner" : "sender")
  }
  sqlite.exec("COMMIT")
  sqlite.exec("ANALYZE")

  await verifyAllPlans("post-ANALYZE", 63)
  assert.ok(localSkill.id)
})

test("edge cases: grant_id/digest NULLs, personal vs org skills, lease expiry, disabled hooks, routing, 0 vs 100+ releases, logo_tag backfill, and FK cascade", async () => {
  const { db, sqlite } = openLoggedDb()
  const now = Date.parse("2026-12-20T12:00:00Z")

  await db.insert(user).values([
    { id: "owner", name: "Owner", email: "owner@example.org", emailVerified: true },
    { id: "upstream", name: "Upstream", email: "upstream@example.org", emailVerified: true },
    { id: "inviter_gone", name: "Gone", email: "gone@example.org", emailVerified: true },
  ])
  await db.insert(organization).values({ id: "org_edge", name: "EdgeOrg", slug: "edge-org", createdAt: new Date(now) })
  const ws = await createWorkspace(db, "owner", "Personal")
  const upWs = await createWorkspace(db, "upstream", "Up")
  const orgWsId = "org_edge"

  const boxA = await pairComputer(db, "owner", ws.id, "BoxA")
  const boxB = await pairComputer(db, "owner", ws.id, "BoxB")
  const boxRemoved = await pairComputer(db, "owner", ws.id, "BoxRemoved")
  const machineA = await machineFromToken(db, `Bearer ${boxA.token}`)
  const machineB = await machineFromToken(db, `Bearer ${boxB.token}`)

  // 1. NULL vs non-NULL grant_id & digest, personal vs org skillLibrary.list()
  const noDigest = await saveItem(db, "owner", ws.id, { kind: "skill", name: "alpha-local", body: "Alpha" })
  const withDigest = await saveItem(db, "owner", ws.id, { kind: "skill", name: "beta-published", body: "Beta" })
  await db.update(everyplaceItems).set({ digest: "sha256:v1", files: {}, publisher: "owner@example.org" }).where(eq(everyplaceItems.id, withDigest.id))

  const upSkill = await saveItem(db, "upstream", upWs.id, { kind: "skill", name: "gamma-shared", body: "Gamma" })
  await db.update(everyplaceItems).set({ digest: "sha256:gamma", version: 5, files: {}, publisher: "upstream@example.org" }).where(eq(everyplaceItems.id, upSkill.id))
  await db.insert(skillGrants).values({ id: "gr_edge", itemId: upSkill.id, email: "owner@example.org", role: "propose" })
  await db.insert(everyplaceItems).values({
    id: "it_gamma_copy",
    workspaceId: ws.id,
    kind: "skill",
    name: "gamma-shared",
    body: "",
    grantId: "gr_edge",
    following: true,
    version: 3,
    updatedAt: now,
  })

  const orgSkillNull = await saveItem(db, orgWsId, orgWsId, { kind: "skill", name: "org-a", body: "Org A" })
  const orgSkillDigest = await saveItem(db, orgWsId, orgWsId, { kind: "skill", name: "org-b", body: "Org B" })
  await db.update(everyplaceItems).set({ digest: "sha256:orgb", files: {}, publisher: "owner@example.org" }).where(eq(everyplaceItems.id, orgSkillDigest.id))

  const personalList = await (await skillLibrary(db, "owner", ws.id)).list()
  assert.deepEqual(
    personalList.skills.map((s) => ({ name: s.name, role: s.role, version: s.version, latest: s.latest, following: s.following, hasDigest: "digest" in s })),
    [
      { name: "alpha-local", role: "owner", version: 1, latest: 1, following: false, hasDigest: false },
      { name: "beta-published", role: "owner", version: 1, latest: 1, following: false, hasDigest: false },
      { name: "gamma-shared", role: "propose", version: 3, latest: 5, following: true, hasDigest: false },
    ],
  )
  const orgList = await organizationSkills(db, "owner", orgWsId, "owner@example.org", true, { action: "list" })
  assert.ok("skills" in orgList)
  assert.deepEqual(
    orgList.skills.map((s) => ({ name: s.name, digest: s.digest ?? null })),
    [
      { name: "org-a", digest: null },
      { name: "org-b", digest: "sha256:orgb" },
    ],
  )

  // 2. 0 vs 105 skill_releases in skillLibrary.show()
  const showZero = await (await skillLibrary(db, "owner", ws.id)).show(noDigest.id)
  assert.equal(showZero.history.length, 0)
  assert.equal(showZero.release.body, "Alpha")

  sqlite.exec("BEGIN")
  const insRel = sqlite.prepare("INSERT OR REPLACE INTO skill_releases (item_id, version, name, body, files, digest, publisher, created_at) VALUES (?, ?, 'beta-published', ?, '{}', ?, 'owner@example.org', ?)")
  for (let vNum = 1; vNum <= 104; vNum++) {
    insRel.run(withDigest.id, vNum, `Release v${vNum}`, `sha256:v${vNum}`, now + vNum * 1000)
  }
  sqlite.exec("COMMIT")
  sqlite.prepare("UPDATE items SET version = 105, digest = 'sha256:v105', body = 'Release v105' WHERE id = ?").run(withDigest.id)
  const showMany = await (await skillLibrary(db, "owner", ws.id)).show(withDigest.id)
  assert.equal(showMany.history.length, 105)
  assert.equal(showMany.history[0]?.version, 105)
  assert.equal(showMany.history[104]?.version, 1)
  assert.equal(showMany.history[0]?.publisher, "owner@example.org")
  assert.equal(showMany.release.version, 105)
  assert.equal(showMany.release.body, "Release v105")

  // 3. Webhooks & deliveries: disabled, pinned machine_id, any_computer=1, removed machine, active vs expired claimed_at lease
  const pinnedA = await createWebhook(db, "owner", v.parse(WebhookBody, {
    id: ws.id, name: "PinnedA", prompt: "A", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "p", machineId: boxA.machineId,
  }))
  const anyHook = await createWebhook(db, "owner", v.parse(WebhookBody, {
    id: ws.id, name: "Any", prompt: "Any", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "p",
  }))
  const removedHook = await createWebhook(db, "owner", v.parse(WebhookBody, {
    id: ws.id, name: "RemovedTarget", prompt: "R", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "p", machineId: boxRemoved.machineId,
  }))
  await removeMachine(db, "owner", ws.id, boxRemoved.machineId)

  // Removed machine leaves machine_id = NULL and any_computer = 0 -> nobody sees its queued deliveries.
  await db.insert(webhookDeliveries).values({
    id: "wd_removed", webhookId: removedHook.id, at: now - 1000, outcome: "accepted", state: "queued", payload: "{}",
  })
  const checkWaiting = async (m: typeof machineA, at: number) => {
    const [row] = await db.select({ w: waitingDeliveries(db, m, at) }).from(user).where(eq(user.id, "owner"))
    return Boolean(row?.w)
  }
  assert.equal(await checkWaiting(machineA, now), false)
  assert.equal(await checkWaiting(machineB, now), false)

  // Active claimed_at lease on pinnedA -> waiting = false; once expired -> waiting = true for A, still false for B!
  await db.insert(webhookDeliveries).values({
    id: "wd_lease", webhookId: pinnedA.id, at: now - 20_000, outcome: "accepted", state: "claimed", machineId: boxA.machineId, claimedAt: now - CLAIM_LEASE_MS + 5_000, payload: "{}",
  })
  assert.equal(await checkWaiting(machineA, now), false)
  assert.equal(await checkWaiting(machineA, now + 6_000), true)
  assert.equal(await checkWaiting(machineB, now + 6_000), false)

  // Also check waitingDeliveriesForRow via deviceSyncFromToken (uses Date.now() internally)!
  const liveNow = Date.now()
  sqlite.prepare("UPDATE webhook_deliveries SET claimed_at = ? WHERE id = 'wd_lease'").run(liveNow - 5_000)
  const syncActive = await deviceSyncFromToken(db, `Bearer ${boxA.token}`, { applied: 0, since: 0 })
  assert.equal(Boolean(syncActive.hooks), false)
  sqlite.prepare("UPDATE webhook_deliveries SET claimed_at = ? WHERE id = 'wd_lease'").run(liveNow - CLAIM_LEASE_MS - 5_000)
  const syncExpired = await deviceSyncFromToken(db, `Bearer ${boxA.token}`, { applied: 0, since: 0 })
  assert.equal(syncExpired.hooks, true)
  // Restore claimed_at for the deterministic `now` assertions below.
  sqlite.prepare("UPDATE webhook_deliveries SET claimed_at = ? WHERE id = 'wd_lease'").run(now - CLAIM_LEASE_MS + 5_000)

  // Disabling pinnedA hides its expired delivery from both waitingDeliveries and claimDeliveries.
  await setWebhookEnabled(db, "owner", { id: ws.id, webhookId: pinnedA.id, enabled: false })
  assert.equal(await checkWaiting(machineA, now + 6_000), false)
  const claimedDisabled = await claimDeliveries(db, machineA, { t3: true, claude: true, codex: true }, now + 6_000)
  assert.equal(claimedDisabled.deliveries.length, 0)

  // Re-enabling pinnedA lets A claim the expired delivery; any_computer=1 lets B claim too.
  await setWebhookEnabled(db, "owner", { id: ws.id, webhookId: pinnedA.id, enabled: true })
  await db.insert(webhookDeliveries).values({
    id: "wd_any", webhookId: anyHook.id, at: now + 6_000, outcome: "accepted", state: "queued", payload: '{"ok":true}',
  })
  assert.equal(await checkWaiting(machineB, now + 6_000), true)
  const claimedB = await claimDeliveries(db, machineB, { t3: true, claude: true, codex: true }, now + 6_000)
  assert.deepEqual(claimedB.deliveries.map((d) => d.id), ["wd_any"])
  const claimedA = await claimDeliveries(db, machineA, { t3: true, claude: true, codex: true }, now + 6_000)
  assert.deepEqual(claimedA.deliveries.map((d) => d.id), ["wd_lease"])

  // 4. listWorkspacesWithLogoTags: warm logo_tag (NULL logo SQL), NULL logo_tag backfill, dirty logo_tag backfill, and logo-less workspace
  const wsWarm = await createWorkspace(db, "owner", "WarmLogo")
  const wsLegacy = await createWorkspace(db, "owner", "LegacyLogo")
  const wsDirty = await createWorkspace(db, "owner", "DirtyLogo")
  const wsPlain = await createWorkspace(db, "owner", "PlainNoLogo")
  await updateWorkspace(db, "owner", wsWarm.id, { logo: LARGE_PNG_1 })
  sqlite.prepare("UPDATE workspaces SET logo = ?, logo_tag = NULL WHERE id = ?").run(LARGE_PNG_2, wsLegacy.id)
  sqlite.prepare("UPDATE workspaces SET logo = ?, logo_tag = '!1234567890ABCDEF' WHERE id = ?").run(LARGE_PNG_2, wsDirty.id)

  const rawRows = await listWorkspacesWithLogoTags(db, "owner")
  const byId = new Map(rawRows.map((row) => [row.id, row]))
  // Warm row skips logo blob in SQL (logo === null, logoTag is 12-char digest).
  assert.equal(byId.get(wsWarm.id)?.logo, null)
  assert.equal(byId.get(wsWarm.id)?.logoTag?.length, 12)
  // Legacy NULL and dirty rows fetch their own exact logo via correlated PK subquery.
  assert.equal(byId.get(wsLegacy.id)?.logo, LARGE_PNG_2)
  assert.equal(byId.get(wsDirty.id)?.logo, LARGE_PNG_2)
  // Logo-less row returns NULL logo and NEVER bleeds another workspace's logo!
  assert.equal(byId.get(wsPlain.id)?.logo, null)
  assert.equal(byId.get(wsPlain.id)?.logoTag, null)

  // workspaceIndex lazily backfills legacy and dirty logo_tags while preserving warm & null logos.
  const idx = await workspaceIndex(db, "owner", null)
  const warmTag = String(sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(wsWarm.id)?.logo_tag)
  const legacyTag = String(sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(wsLegacy.id)?.logo_tag)
  const dirtyTag = String(sqlite.prepare("SELECT logo_tag FROM workspaces WHERE id = ?").get(wsDirty.id)?.logo_tag)
  assert.equal(legacyTag.length, 12)
  assert.equal(dirtyTag, legacyTag)
  assert.notEqual(warmTag, legacyTag)
  assert.equal(idx.workspaces.find((w) => w.id === wsWarm.id)?.logo, workspaceLogoUrl(wsWarm.id, warmTag))
  assert.equal(idx.workspaces.find((w) => w.id === wsLegacy.id)?.logo, workspaceLogoUrl(wsLegacy.id, legacyTag))
  assert.equal(idx.workspaces.find((w) => w.id === wsDirty.id)?.logo, workspaceLogoUrl(wsDirty.id, dirtyTag))
  assert.equal(idx.workspaces.find((w) => w.id === wsPlain.id)?.logo, null)

  // Second call is warm across all 3 logo workspaces (zero blobs read in SQL).
  const rawWarm = await listWorkspacesWithLogoTags(db, "owner")
  for (const row of rawWarm) assert.equal(row.logo, null)

  // 5. DELETE FROM user cascades invitations via invitation_inviter_id_idx without touching other inviters.
  await db.insert(invitation).values([
    { id: "inv_g1", organizationId: "org_edge", email: "a@example.org", role: "member", status: "pending", expiresAt: new Date(now + 60_000), createdAt: new Date(now), inviterId: "inviter_gone" },
    { id: "inv_g2", organizationId: "org_edge", email: "b@example.org", role: "member", status: "accepted", expiresAt: new Date(now + 60_000), createdAt: new Date(now), inviterId: "inviter_gone" },
    { id: "inv_keep", organizationId: "org_edge", email: "c@example.org", role: "member", status: "pending", expiresAt: new Date(now + 60_000), createdAt: new Date(now), inviterId: "owner" },
  ])
  await db.delete(user).where(eq(user.id, "inviter_gone"))
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM invitation WHERE inviter_id = ?", "inviter_gone"), 0)
  assert.equal(countQuery(sqlite, "SELECT count(*) AS n FROM invitation WHERE id = ?", "inv_keep"), 1)
  assert.ok(orgSkillNull.id)
})
