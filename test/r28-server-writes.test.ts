import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import * as v from "valibot"
import { user } from "../server/databases/default/auth.ts"
import { webhooks } from "../server/databases/default/everyplace.ts"
import { agentLibrary, setAgentAccess } from "../server/utils/agent-library.ts"
import { createWorkspace, saveItem } from "../server/utils/everyplace.ts"
import { historyPage, HistoryQuery } from "../server/utils/history.ts"
import { skillLibrary } from "../server/utils/skill-library.ts"
import { createTask, TaskBody } from "../server/utils/tasks.ts"
import { claimDeliveriesFromToken } from "../server/utils/webhooks.ts"
import { nextRun, type TaskSchedule } from "../shared/schedule.ts"
import { measuredD1, testDb, byId } from "./helpers.ts"

const heavy = "x".repeat(200_000)
const text = (name: string, extra = "") => `---\nname: ${name}\ndescription: Check a page\n---\n${extra}`
const folder = (extra = "", files: Record<string, string> = { "refs/a.md": "one" }, name = "review") => ({ name, body: text(name, extra), files })
const sheet = "<p>\u00e9 \"quoted\" \u{1f600}\u2028</p>"

async function setup() {
  const env = await measuredD1()
  const owner = await env.account("owner")
  await setAgentAccess(env.db, "owner", owner.workspace, "publish")
  const agent = agentLibrary(env.db, "owner", "Claude")
  const item = (id: string) => env.sqlite.prepare("SELECT * FROM items WHERE id = ?").get(id)!
  const files = (id: string) => JSON.parse(String(item(id).files)) as Record<string, string>
  const proposals = () => env.sqlite.prepare("SELECT id, files FROM skill_proposals ORDER BY created_at, rowid").all()
  const actions = async () => (await historyPage(env.db, owner.workspace, v.parse(HistoryQuery, { type: "skill.action" }))).entries.length
  return { ...env, owner, agent, item, files, proposals, actions }
}

// --- Reviews ------------------------------------------------------------------------------------

test("a rejected proposal is deleted without being read, and a missing one changes and records nothing", async () => {
  const { sqlite, track, owner, item, proposals, actions } = await setup()
  const { itemId } = await owner.library.run({ action: "publish", ...folder() })
  const { itemId: other } = await owner.library.run({ action: "publish", ...folder("", {}, "other") })
  await owner.library.run({ action: "propose", itemId, version: 1, ...folder(heavy) })
  await owner.library.run({ action: "propose", itemId, version: 1, ...folder("approved") })
  const [rejected, approved] = proposals().map(row => String(row.id)) as [string, string]
  const review = (proposalId: string, approve: boolean, id = itemId) => owner.library.run({ action: "review", itemId: id, proposalId, approve }, true)

  await assert.rejects(review("pr_none", false), { status: 404 })
  await assert.rejects(review("pr_none", true), { status: 404 })
  await assert.rejects(review(rejected, false, other), { status: 404 })
  assert.equal(proposals().length, 2)
  assert.equal(await actions(), 0)

  const { trips, read } = await track(() => review(rejected, false))
  assert.equal(trips, 2)
  assert.ok(read < 1500, `read ${read} bytes`)
  assert.deepEqual(proposals().map(row => row.id), [approved])
  assert.equal(item(itemId).version, 1)
  assert.equal(await actions(), 1)
  await assert.rejects(review(rejected, false), { status: 404 })
  assert.equal(await actions(), 1)

  await review(approved, true)
  assert.equal(item(itemId).body, folder("approved").body)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM skill_proposals").get()!.n, 0)
  assert.equal(await actions(), 2)
})

// --- Agent edits --------------------------------------------------------------------------------

test("an agent edits and proposes without the old files being read, and the design sheet stays", async () => {
  const { track, owner, agent, files, proposals } = await setup()
  const { itemId } = await owner.library.run({ action: "publish", ...folder("", { "a.md": heavy, "design-sheet.html": sheet }) })
  const next = folder("", { "b.md": "two" })

  const proposed = await track(() => agent.propose(owner.workspace, { itemId, version: 1, ...next }))
  assert.ok(proposed.read < 1500, `read ${proposed.read} bytes`)
  assert.deepEqual(JSON.parse(String(proposals()[0]!.files)), { "design-sheet.html": sheet, "b.md": "two" })

  const edited = await track(() => agent.publish(owner.workspace, next.name, next.body, { itemId, version: 1 }, next.files))
  assert.ok(edited.read < 1500, `read ${edited.read} bytes`)
  assert.deepEqual(files(itemId), { "design-sheet.html": sheet, "b.md": "two" })

  await agent.publish(owner.workspace, next.name, next.body, { itemId, version: 2 }, { "design-sheet.html": "" })
  await agent.publish(owner.workspace, next.name, next.body, { itemId, version: 3 }, { "c.md": "three" })
  assert.deepEqual(files(itemId), { "design-sheet.html": "", "c.md": "three" })
  await assert.rejects(agent.publish(owner.workspace, next.name, next.body, { itemId, version: 4 }, { "Design-Sheet.html": "x" }), { status: 400 })
})

test("a proposal for a shared skill keeps the original's design sheet", async () => {
  const { owner, account, db, proposals } = await setup()
  const guest = await account("guest")
  await setAgentAccess(db, "guest", guest.workspace, "publish")
  const { itemId } = await owner.library.run({ action: "publish", ...folder("", { "design-sheet.html": sheet }) })
  await owner.library.run({ action: "share", itemId, email: "guest@example.test", role: "propose" })
  const { id: invitationId } = (await guest.library.list()).invitations[0]!
  const { itemId: local } = await guest.library.run({ action: "accept", invitationId, version: 1 })
  await agentLibrary(db, "guest").propose(guest.workspace, { itemId: local, version: 1, ...folder("new", {}) })
  assert.deepEqual(JSON.parse(String(proposals()[0]!.files)), { "design-sheet.html": sheet })
})

test("a skill whose only file is its design sheet is edited without files, also where SQLite counts in BigInt", async () => {
  const db = testDb()
  const sqlite = (db as unknown as { $client: DatabaseSync }).$client
  await db.insert(user).values({ id: "owner", name: "owner", email: "owner@example.test", emailVerified: true })
  const { id: workspace } = await createWorkspace(db, "owner", "Work")
  await setAgentAccess(db, "owner", workspace, "publish")
  const library = await skillLibrary(db, "owner", workspace)
  const only = (await library.run({ action: "publish", ...folder("", { "design-sheet.html": sheet }) })).itemId
  const more = (await library.run({ action: "publish", ...folder("", { "design-sheet.html": sheet, "a.md": "one" }, "more") })).itemId
  const agent = agentLibrary(db, "owner")
  const read = () => sqlite.prepare("SELECT version, files FROM items WHERE id = ?").get(only)!

  await agent.publish(workspace, "review", text("review", "two"), { itemId: only, version: 1 })
  assert.deepEqual([read().version, JSON.parse(String(read().files))], [2, { "design-sheet.html": sheet }])

  const prepare = sqlite.prepare.bind(sqlite)
  let counted = 0
  sqlite.prepare = (query: string) => {
    const statement = prepare(query)
    if (query.includes("json_each") && query.includes("count(*)")) {
      counted++
      statement.setReadBigInts(true)
    }
    return statement
  }
  try {
    await agent.publish(workspace, "review", text("review", "three"), { itemId: only, version: 2 })
    // Another file is hidden from get_skill too, so leaving files out is refused rather than dropping it.
    await assert.rejects(agent.publish(workspace, "more", text("more", "two"), { itemId: more, version: 1 }), { status: 409 })
  } finally {
    sqlite.prepare = prepare
  }
  assert.ok(counted >= 2)
  assert.deepEqual([read().version, JSON.parse(String(read().files))], [3, { "design-sheet.html": sheet }])
})

// --- Saved items --------------------------------------------------------------------------------

test("saving an item returns what the database holds without reading the text back", async () => {
  const { db, sqlite, track, owner, item } = await setup()
  const save = (input: Parameters<typeof saveItem>[3]) => saveItem(db, "owner", owner.workspace, input)
  const body = heavy + "\u00e9\r\n\u2028\u{1f600}"
  const created = await save({ kind: "instruction", name: "fleet.md", body: "one", source: "" })
  const { result, read } = await track(() => save({ kind: "instruction", name: "team.md", body, source: "file:x", id: created.id, version: 1 }))
  assert.ok(read < 1500, `read ${read} bytes`)
  const row = item(created.id)
  assert.deepEqual(result, { id: created.id, kind: "instruction", name: "team.md", body, source: "file:x", version: 2, updatedAt: row.updated_at })
  assert.deepEqual([row.name, row.body, row.source, row.version], ["team.md", body, "file:x", 2])

  // The fields a save does not send still come from the row.
  const skill = await save({ kind: "skill", name: "review", body: text("review"), source: "" })
  sqlite.prepare("UPDATE items SET files = ?, opt_in = 1 WHERE id = ?").run(JSON.stringify({ "a.md": "one" }), skill.id)
  const edited = await save({ kind: "skill", name: "review", body: text("review", "two"), source: "", id: skill.id, version: 1 })
  assert.deepEqual(edited, {
    id: skill.id, kind: "skill", name: "review", body: text("review", "two"), source: "", version: 2, updatedAt: item(skill.id).updated_at,
    files: { "a.md": "one" }, managed: true, optIn: true,
  })

  await assert.rejects(save({ kind: "instruction", name: "team.md", body: "late", source: "", id: created.id, version: 1 }), (error: { status: number; data: { current: unknown } }) => {
    assert.equal(error.status, 409)
    assert.deepEqual(error.data.current, result)
    return true
  })
})

// --- Rollbacks ----------------------------------------------------------------------------------

test("a rollback copies the release inside the database and publishes it as a new version", async () => {
  const { sqlite, track, owner, account, item, actions } = await setup()
  const guest = await account("guest")
  const { itemId } = await owner.library.run({ action: "publish", ...folder(heavy, { "a.md": heavy }) })
  await owner.library.run({ action: "share", itemId, email: "guest@example.test", role: "publish" })
  const { id: invitationId } = (await guest.library.list()).invitations[0]!
  const { itemId: local } = await guest.library.run({ action: "accept", invitationId, version: 1 })
  await guest.library.run({ action: "update", itemId: local, version: 1, following: true })
  await owner.library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  const content = (row: Record<string, unknown>) => [row.name, row.body, row.files, row.digest]
  const release = (version: number) => content(sqlite.prepare("SELECT * FROM skill_releases WHERE item_id = ? AND version = ?").get(itemId, version)!)
  const rollback = (version: number, restore: number) => owner.library.run({ action: "rollback", itemId, version, restore }, true)

  const { trips, read, sent } = await track(() => rollback(2, 1))
  assert.equal(trips, 3)
  assert.ok(read < 1500 && sent < 2500, `read ${read}, sent ${sent} bytes`)
  assert.equal(item(itemId).version, 3)
  assert.equal(item(itemId).publisher, "owner@example.test")
  assert.equal(JSON.parse(String(item(itemId).authorship)).action, "skill.restored")
  assert.deepEqual(content(item(itemId)), release(1))
  assert.deepEqual(release(3), release(1))
  assert.deepEqual([item(local).version, ...content(item(local))], [3, ...release(1)])
  assert.equal(await actions(), 1)

  await assert.rejects(rollback(2, 1), { status: 409 })
  await assert.rejects(rollback(3, 99), { status: 404 })
  // Somebody publishes between the read and the write.
  await assert.rejects(track(() => rollback(3, 2), trip => {
    if (trip === 3) sqlite.prepare("UPDATE items SET version = 4 WHERE id = ?").run(itemId)
  }), { status: 409 })
  assert.deepEqual(content(item(itemId)), release(1))
  assert.equal(await actions(), 1)

  // A grant holder restores the original, unless the grant only reads.
  await guest.library.run({ action: "rollback", itemId: local, version: 4, restore: 2 })
  assert.deepEqual([item(itemId).version, item(itemId).publisher], [5, "guest@example.test"])
  assert.deepEqual(content(item(itemId)), release(2))
  await owner.library.run({ action: "share", itemId, email: "guest@example.test", role: "read" })
  await assert.rejects(guest.library.run({ action: "rollback", itemId: local, version: 5, restore: 1 }), { status: 403 })
})

test("a rollback to another name is refused, and a release or skill without a digest still publishes as a folder", async () => {
  const { sqlite, owner, item } = await setup()
  const { itemId } = await owner.library.run({ action: "publish", ...folder("one") })
  await owner.library.run({ action: "publish", itemId, version: 1, ...folder("two") })
  const digest = sqlite.prepare("SELECT digest FROM skill_releases WHERE item_id = ? AND version = 1").get(itemId)!.digest
  sqlite.prepare(`INSERT INTO skill_releases(item_id, version, name, body, files, digest, publisher, created_at)
    SELECT item_id, 90, 'older', body, files, digest, publisher, 1 FROM skill_releases WHERE item_id = ? AND version = 1`).run(itemId)
  const rollback = (version: number, restore: number) => owner.library.run({ action: "rollback", itemId, version, restore })

  await assert.rejects(rollback(2, 90), { status: 409, message: "Publish a new skill to use a different name." })
  assert.deepEqual([item(itemId).version, item(itemId).body], [2, folder("two").body])

  sqlite.prepare("UPDATE items SET digest = NULL WHERE id = ?").run(itemId)
  await rollback(2, 1)
  assert.deepEqual([item(itemId).version, item(itemId).body, item(itemId).digest], [3, folder("one").body, digest])
})

// --- Scheduled tasks ----------------------------------------------------------------------------

test("due tasks that share a schedule each advance to its own next run, across clock changes", async t => {
  const { db, sqlite, owner } = await setup()
  sqlite.prepare("INSERT INTO machines(id,workspace_id,name,token_hash,last_seen,created_at) VALUES ('mc_1',?,'pc','x',1,1)").run(owner.workspace)
  const schedules = ["Europe/Madrid", "America/New_York"].flatMap((timeZone): TaskSchedule[] => [
    { every: "hour", timeZone }, { every: "6h", timeZone },
    { every: "day", at: "02:30", days: [0, 1, 2, 3, 4, 5, 6], timeZone }, { every: "day", at: "02:30", days: [1, 3], timeZone },
    { every: "week", at: "02:30", days: [0], timeZone },
  ])
  // 20 tasks, so that a schedule repeats in a second statement.
  const tasks: { id: string; schedule: TaskSchedule }[] = []
  for (const schedule of [...schedules, ...schedules]) {
    const { id } = await createTask(db, "owner", v.parse(TaskBody, {
      id: owner.workspace, name: "Task " + tasks.length, prompt: "Review.", provider: "claudeAgent", model: "claude-sonnet-5-5", project: "app", schedule,
    }), 0)
    tasks.push({ id, schedule })
  }
  for (const now of ["2026-03-08T06:50:00Z", "2026-03-29T00:50:00Z", "2026-07-01T10:20:00Z", "2026-10-25T00:20:00Z", "2026-11-01T05:40:00Z"].map(Date.parse)) {
    await db.update(webhooks).set({ nextRunAt: now })
    await claimDeliveriesFromToken(db, byId({ id: "mc_1", workspaceId: owner.workspace, skillsOnly: false }), { t3: true, claude: true, codex: true }, now)
    for (const { id, schedule } of tasks) {
      const [task] = await db.select({ next: webhooks.nextRunAt }).from(webhooks).where(eq(webhooks.id, id))
      assert.equal(task!.next, nextRun(schedule, now), `${JSON.stringify(schedule)} at ${new Date(now).toISOString()}`)
    }
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM webhook_deliveries WHERE replay_key = ?").get(`schedule:${now}`)!.n, tasks.length)
  }

  // Finding a slot formats dates, so 20 tasks on one schedule format no more than one does.
  const format = t.mock.method(Intl.DateTimeFormat.prototype, "formatToParts")
  const formats = async (count: number) => {
    const now = Date.parse("2026-07-01T10:20:00Z")
    await db.update(webhooks).set({ nextRunAt: null })
    for (const { id } of tasks.slice(0, count)) await db.update(webhooks).set({ nextRunAt: now, schedule: schedules[0]! }).where(eq(webhooks.id, id))
    format.mock.resetCalls()
    await claimDeliveriesFromToken(db, byId({ id: "mc_1", workspaceId: owner.workspace, skillsOnly: false }), { t3: true, claude: true, codex: true }, now)
    return format.mock.callCount()
  }
  const one = await formats(1)
  assert.ok(one > 0)
  assert.equal(await formats(tasks.length), one)
})
