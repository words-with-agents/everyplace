import assert from "node:assert/strict"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { test } from "node:test"
import { limitationReport } from "../cli/src/usage/limitations.mjs"
import { everyplaceMachines } from "../server/databases/default/everyplace.ts"
import { deviceSync } from "../server/utils/everyplace.ts"
import { reportLimitation, workspaceLimitations } from "../server/utils/limitations.ts"
import { updateOrganizationSkills } from "../server/utils/organization-install.ts"
import { rawWorkflowDaysQuery } from "../server/utils/workflows.ts"
import { readPreferenceName } from "../shared/read-preference.ts"
import { testD1, testDb } from "./helpers.ts"

function profile() {
  const logged: { sql: string; params: SQLInputValue[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params: params as SQLInputValue[] }) } })
  const sqlite = db.$client as DatabaseSync
  sqlite.exec(`
    INSERT INTO workspaces(id,user_id,name,created_at,agent_access,agent_usage_access)
      VALUES ('ws','owner','Personal',1,'publish',1), ('other','guest','Other',1,'off',0);
    INSERT INTO machines(id,workspace_id,name,token_hash,last_seen,created_at) VALUES
      ('mc_a','ws','Laptop','a',1,1), ('mc_b','ws','Desktop','b',1,1);`)
  function query(fragment: string) {
    const statement = logged.findLast(q => q.sql.includes(fragment))
    assert.ok(statement, fragment)
    const { sql, params } = statement
    const plan = sqlite.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).map(row => row.detail).join("\n")
    return { plan, rows: sqlite.prepare(sql).all(...params) }
  }
  return { db, sqlite, query }
}

test("held sync seeks only this profile's connections for the selected computer", async () => {
  const { db, sqlite, query } = profile()
  sqlite.exec(`
    INSERT INTO items(id,workspace_id,kind,name,body,updated_at) VALUES
      ('conn','ws','connection','Docs','https://docs.test',1),
      ('foreign','other','connection','Mail','https://mail.test',1);
    INSERT INTO connection_inventory VALUES ('ws',1,'[{"slug":"docs","connection":{"itemId":"conn","readVersion":1}}]');`)
  sqlite.prepare(`INSERT INTO items(id,workspace_id,kind,name,body,updated_at,opt_in,read_preference)
    VALUES ('pref','ws','instruction',?,'saved',1,1,?)`).run(readPreferenceName,
    JSON.stringify({ machineId: "mc_a", apps: [{ slug: "docs", itemId: "conn", readVersion: 1 }] }))
  sqlite.exec("DELETE FROM skill_exclusions WHERE item_id = 'pref' AND machine_id = 'mc_a'")
  for (const machine of await db.select().from(everyplaceMachines)) {
    const report = { since: 0, applied: 0, skillFiles: true, connectionTargets: true }
    const full = await deviceSync(db, machine, report)
    const held = await deviceSync(db, machine, { ...report, holdsItems: true })
    assert.deepEqual(held, full)
    const selected = machine.id === "mc_a"
    assert.equal(held.items?.some(item => item.id === "pref"), selected)
    const { plan, rows } = query('as "connections"')
    assert.doesNotMatch(plan, /\bSCAN\b/)
    assert.match(plan, /SEARCH pref .*INDEX items_/)
    assert.match(plan, /SEARCH items .*INDEX items_/)
    assert.deepEqual(JSON.parse(String(rows[0]!.connections)).map((item: { id: string }) => item.id), selected ? ["conn"] : [])
  }
})

test("private reports skip workflow JSON only without reports and retain incomplete coverage", async () => {
  const { db, sqlite, query } = profile()
  const day = "2026-12-10"
  const now = Date.parse(day + "T12:00Z")
  const filters = { id: "ws", days: 1, includeDetails: true }
  const workflow = JSON.stringify([{
    source: "gateway", intent: "publish", actor: "agent", server: "docs", tool: "publish",
    runs: 1, attempts: 1, failures: 1, failedRuns: 1, recoveredRuns: 0, repeatedRuns: 0, skipped: 0,
    confirmed: 0, pending: 0, unknown: 0, unattributed: 0, emptySearches: 0, toolErrors: 1, transportErrors: 0, durationMs: 200,
  }])
  const issue = { server: "docs", tool: "publish", feedback_type: "issue", reports: 1, completed: 0, blocked: 1 }
  const direct = { feedback_type: "issue", tool_name: "docs.publish", task_completed: false, summary: "Failed" } as const
  sqlite.prepare("INSERT INTO workflow_days(machine_id,day,updated_at,rows) VALUES ('mc_a',?,?,?)").run(day, now, workflow)
  // Other profiles, old reports and computers with skills-only access cannot enable this projection.
  sqlite.exec(`INSERT INTO machines(id,workspace_id,name,token_hash,last_seen,created_at,skills_only)
    VALUES ('mc_c','ws','Restricted','c',1,1,1), ('mc_d','other','Guest','d',1,1,0)`)
  const reported = JSON.stringify([issue])
  sqlite.prepare(`INSERT INTO limitation_days(machine_id,day,updated_at,rows)
    VALUES ('mc_c',?,1,?), ('mc_d',?,1,?), ('mc_a','2026-12-09',1,?)`)
    .run(day, reported, day, reported, reported)
  sqlite.prepare("INSERT INTO direct_limitations(workspace_id,at,report) VALUES ('other',?,?), ('ws',1,?)")
    .run(now, JSON.stringify(direct), JSON.stringify(direct))
  const check = async (issues: typeof issue[], sent = false) => {
    sqlite.prepare("INSERT OR REPLACE INTO limitation_days(machine_id,day,updated_at,rows) VALUES ('mc_a',?,?,?)")
      .run(day, now, JSON.stringify(issues))
    const workflows = await rawWorkflowDaysQuery(db, "ws", day, day)
    assert.equal(workflows.find(row => row.day)?.rows, workflow)
    const result = await workspaceLimitations(db, "owner", filters, now)
    const { plan, rows } = query('left join "workflow_days"')
    assert.match(plan, /SEARCH limitation_days .*INDEX/)
    assert.match(plan, /SEARCH direct_limitations .*INDEX/)
    assert.equal(rows.find(row => row.day)?.rows, issues.length || sent ? workflow : "[]")
    const snapshots = [{ day, machineId: "mc_a", updatedAt: now, rows: issues, complete: true }]
    assert.deepEqual(result, limitationReport(snapshots, workflows.map(row => ({ ...row, complete: row.day !== null })),
      filters, 2, now, sent ? [{ ...direct, at: now }] : []))
    assert.equal(result.observed.rows.length, issues.length || sent ? 1 : 0)
    return result.observed.coverage
  }
  assert.equal((await check([])).completeDays, 0)
  sqlite.exec("INSERT INTO workflow_days(machine_id,day,updated_at,rows) SELECT 'mc_b',day,updated_at,rows FROM workflow_days")
  assert.equal((await check([])).completeDays, 1)
  await check([issue])
  await reportLimitation(db, "owner", "ws", direct, now)
  await check([], true)
  await check([issue], true)
})

function organization(count: number) {
  let trips = 0
  const { db, sqlite } = testD1(async () => { trips++ })
  sqlite.exec(`
    INSERT INTO workspaces(id,user_id,name,created_at) VALUES ('ws','owner','Personal',1);
    INSERT INTO user(id,name,email) VALUES ('owner','Owner','owner@example.org');
    INSERT INTO organization(id,name,slug,created_at,metadata) VALUES ('org','Team','team',1,'{"createdBy":"owner"}');`)
  const source = sqlite.prepare(`INSERT INTO items(id,workspace_id,kind,name,body,files,digest,publisher,version,updated_at)
    VALUES (?,'org','skill',?,?,'{"ref.md":"new"}',?,'owner',2,1)`)
  const grant = sqlite.prepare(`INSERT INTO skill_grants(id,member_id,item_id,email,role) SELECT ?,id,?,'ws','propose' FROM member`)
  const copy = sqlite.prepare(`INSERT INTO items(id,workspace_id,kind,name,body,grant_id,updated_at) VALUES (?,'ws','skill',?,'old',?,1)`)
  for (let i = count - 1; i >= 0; i--) {
    source.run("src" + i, "skill-" + i, "body" + i, "hash" + i)
    grant.run("g" + i, "src" + i)
    copy.run("it" + i, "old-" + i, "g" + i)
  }
  const update = (filters: { slug?: string; name?: string } = {}, user = "owner", workspace = "ws") =>
    updateOrganizationSkills(db, user, workspace, { action: "update", ...filters })
  return { update, sqlite, trips: () => trips }
}

test("100 organization updates copy releases in one D1 statement, sorted by item ID, once", async t => {
  const { update, sqlite, trips } = organization(100)
  const prepare = t.mock.method(sqlite, "prepare")
  const { updated } = await update()
  assert.equal(trips(), 1)
  assert.equal(prepare.mock.callCount(), 1)
  assert.match(prepare.mock.calls[0]!.arguments[0], /UPDATE .*\bFROM\b.*RETURNING/is)
  const ids = Array.from({ length: 100 }, (_, i) => "it" + i).sort()
  assert.deepEqual(updated.map(row => ({ ...row })), ids.map(itemId => ({
    itemId, slug: "team", name: "skill-" + itemId.slice(2), version: 2,
  })))
  assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM items dest JOIN skill_grants g ON dest.grant_id = g.id
    JOIN items src ON g.item_id = src.id WHERE (dest.body,dest.files,dest.digest,dest.name,dest.version) =
      (src.body,src.files,src.digest,src.name,src.version) AND dest.updated_at > 1`).get()?.n, 100)
  assert.deepEqual(await update(), { updated: [] })
  assert.equal(trips(), 2)
})

test("organization updates require the member, destination, source, filters and a newer version", async () => {
  const { update, sqlite } = organization(6)
  sqlite.exec(`
    UPDATE items SET following = 1 WHERE id = 'it2';
    UPDATE items SET version = 3 WHERE id = 'it3';
    UPDATE items SET workspace_id = 'ws' WHERE id = 'src4';`)
  assert.deepEqual(await update({}, "stranger"), { updated: [] })
  assert.deepEqual(await update({}, "owner", "org"), { updated: [] })
  assert.deepEqual(await update({ slug: "other", name: "skill-0" }), { updated: [] })
  assert.deepEqual((await update({ slug: "team", name: "skill-0" })).updated.map(r => r.itemId), ["it0"])
  assert.deepEqual((await update({ name: "skill-1" })).updated.map(r => r.itemId), ["it1"])
  assert.deepEqual((await update({ slug: "team" })).updated.map(r => r.itemId), ["it5"])
  assert.deepEqual(await update(), { updated: [] })
})

test("competing organization updates return each changed item exactly once", async () => {
  const { update, trips } = organization(3)
  const results = await Promise.all([update({ name: "skill-1" }), update(), update()])
  assert.equal(trips(), 3)
  assert.deepEqual(results.flatMap(result => result.updated.map(row => row.itemId)).sort(), ["it0", "it1", "it2"])
  assert.deepEqual(await update(), { updated: [] })
})
