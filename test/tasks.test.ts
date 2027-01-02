import assert from "node:assert/strict"
import { test } from "node:test"
import { eq } from "drizzle-orm"
import { history, historyUsage } from "../server/databases/default/history.ts"
import * as v from "valibot"
import { reactive } from "vue"
import * as deliveries from "../app/utils/deliveries.ts"
import * as schedules from "../shared/schedule.ts"
import { nextRun, Schedule } from "../shared/schedule.ts"
import { webhookDeliveries, webhooks } from "../server/databases/default/everyplace.ts"
import { deviceSync, machineFromToken } from "../server/utils/everyplace.ts"
import { sha256 } from "../server/utils/tokens.ts"
import { createTask, deleteTask, listTasks, runTask, TaskBody, TaskUpdate, updateTask } from "../server/utils/tasks.ts"
import { claimDeliveriesFromToken, createWebhook, deleteWebhook, listWebhooks, receiveWebhook, reportDeliveryFromToken, setWebhookEnabled, WebhookBody } from "../server/utils/webhooks.ts"
import { privateWorkspaces, testDb, pairComputer, byId } from "./helpers.ts"
import { component } from "./vue-sfc.ts"

const at = (iso: string) => Date.parse(iso)
const iso = (ms: number) => new Date(ms).toISOString()
const schedule = (input: Record<string, unknown>) => v.parse(Schedule, input)
const runs = (input: Record<string, unknown>, after: string, count = 1) => {
  const found: string[] = []
  let from = at(after)
  for (let i = 0; i < count; i++) found.push(iso(from = nextRun(schedule(input), from)))
  return found
}

test("each schedule runs at its wall clock time, strictly after the given instant", () => {
  assert.deepEqual(runs({ every: "hour", timeZone: "UTC" }, "2026-01-15T10:20:00Z", 2), ["2026-01-15T11:00:00.000Z", "2026-01-15T12:00:00.000Z"])
  // Half-hour offsets: the top of the local hour.
  assert.deepEqual(runs({ every: "hour", timeZone: "Asia/Kolkata" }, "2026-01-15T10:20:00Z"), ["2026-01-15T10:30:00.000Z"])
  assert.deepEqual(runs({ every: "6h", timeZone: "UTC" }, "2026-01-15T12:00:00Z", 3), ["2026-01-15T18:00:00.000Z", "2026-01-16T00:00:00.000Z", "2026-01-16T06:00:00.000Z"])
  assert.deepEqual(runs({ every: "day", timeZone: "Europe/Madrid" }, "2026-01-15T10:00:00Z", 2), ["2026-01-16T08:00:00.000Z", "2026-01-17T08:00:00.000Z"])
  // 15 January 2026 is a Thursday. Weekdays only skip the weekend.
  assert.deepEqual(runs({ every: "day", at: "18:30", days: [5, 1, 2, 3, 4], timeZone: "UTC" }, "2026-01-15T19:00:00Z", 2), ["2026-01-16T18:30:00.000Z", "2026-01-19T18:30:00.000Z"])
  assert.deepEqual(runs({ every: "week", timeZone: "UTC" }, "2026-01-15T10:00:00Z", 2), ["2026-01-19T09:00:00.000Z", "2026-01-26T09:00:00.000Z"])
  assert.deepEqual(runs({ every: "week", at: "07:00", days: [0], timeZone: "UTC" }, "2026-01-18T06:59:00Z"), ["2026-01-18T07:00:00.000Z"])
})

test("a daily time stays the same local time across both daylight saving changes", () => {
  // Madrid moves from +1 to +2 on 29 March 2026 and back on 25 October 2026.
  const three = { every: "day", at: "03:00", timeZone: "Europe/Madrid" }
  assert.deepEqual(runs(three, "2026-03-28T00:00:00Z", 3), ["2026-03-28T02:00:00.000Z", "2026-03-29T01:00:00.000Z", "2026-03-30T01:00:00.000Z"])
  assert.deepEqual(runs(three, "2026-10-24T00:00:00Z", 3), ["2026-10-24T01:00:00.000Z", "2026-10-25T02:00:00.000Z", "2026-10-26T02:00:00.000Z"])
})

test("a skipped local time runs at the next valid minute, and a repeated one runs once", () => {
  // New York skips 02:00-03:00 on 8 March 2026 and repeats 01:00-02:00 on 1 November 2026.
  assert.deepEqual(runs({ every: "day", at: "02:30", timeZone: "America/New_York" }, "2026-03-07T12:00:00Z", 2), ["2026-03-08T07:00:00.000Z", "2026-03-09T06:30:00.000Z"])
  assert.deepEqual(runs({ every: "day", at: "01:30", timeZone: "America/New_York" }, "2026-10-31T12:00:00Z", 2), ["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z"])
  const hourly = { every: "hour", timeZone: "America/New_York" }
  assert.deepEqual(runs(hourly, "2026-03-08T06:00:00Z", 2), ["2026-03-08T07:00:00.000Z", "2026-03-08T08:00:00.000Z"])
  assert.deepEqual(runs(hourly, "2026-11-01T05:00:00Z", 2), ["2026-11-01T07:00:00.000Z", "2026-11-01T08:00:00.000Z"])
})

test("a schedule is a small object with defaults filled in", () => {
  assert.deepEqual(schedule({ every: "day", timeZone: "UTC" }), { every: "day", at: "09:00", days: [0, 1, 2, 3, 4, 5, 6], timeZone: "UTC" })
  assert.deepEqual(schedule({ every: "week", timeZone: "UTC" }), { every: "week", at: "09:00", days: [1], timeZone: "UTC" })
  assert.deepEqual(schedule({ every: "day", days: [3, 1, 3], timeZone: "UTC" }).days, [1, 3])
  for (const bad of [
    { every: "hour", at: "09:00", timeZone: "UTC" }, { every: "6h", days: [1], timeZone: "UTC" },
    { every: "week", days: [1, 2], timeZone: "UTC" }, { every: "day", at: "24:00", timeZone: "UTC" },
    { every: "day", days: [7], timeZone: "UTC" }, { every: "day", timeZone: "Mars/Olympus" }, { every: "day", timeZone: "" },
    { every: "minute", timeZone: "UTC" }, { cron: "* * * * *", every: "day", timeZone: "UTC" },
  ]) assert.equal(v.safeParse(Schedule, bad).success, false, JSON.stringify(bad))
})

const runners = { t3: true, claude: true, codex: true }
const hourly = { every: "hour", timeZone: "UTC" }
const T0 = at("2026-01-15T10:20:00Z")
const SLOT = at("2026-01-15T11:00:00Z")

async function setup(logger?: Parameters<typeof testDb>[0]) {
  const db = testDb(logger)
  const [ws] = await privateWorkspaces(db, "owner")
  const pair = async (name: string) => machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", ws!.id, name)).token)
  const laptop = await pair("Laptop")
  const create = (extra: Record<string, unknown> = {}, now = T0) => createTask(db, "owner", v.parse(TaskBody, {
    id: ws!.id, name: "Morning review", prompt: "Review open pull requests.", provider: "claudeAgent", model: "claude-sonnet-5-5",
    project: "everyplace", schedule: hourly, ...extra,
  }), now)
  const update = (taskId: string, change: Record<string, unknown>, now: number) =>
    updateTask(db, "owner", v.parse(TaskUpdate, { id: ws!.id, taskId, ...change }), now)
  const runRows = (taskId: string) => db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, taskId))
  const next = async (taskId: string) => (await db.select({ next: webhooks.nextRunAt }).from(webhooks).where(eq(webhooks.id, taskId)))[0]!.next
  /** A computer that takes runs asks for work. That is what queues a due run. */
  const take = (machine: typeof laptop, now: number) => claimDeliveriesFromToken(db, byId(machine), runners, now)
  return { db, ws: ws!, pair, laptop, create, update, runRows, next, take }
}

test("an edit after eligibility leaves the slot due for a capable computer", async () => {
  let edit: (() => void) | undefined
  const { db, laptop, create, runRows, next, take } = await setup({
    logQuery(query) {
      if (edit && query.startsWith('delete from "webhook_deliveries"')) {
        const apply = edit
        edit = undefined
        apply()
      }
    },
  })
  const task = await create()
  edit = () => db.update(webhooks).set({ worktreeBase: "main" }).where(eq(webhooks.id, task.id)).run()
  await claimDeliveriesFromToken(db, byId(laptop), { t3: false, claude: true, codex: false }, SLOT)
  assert.equal(edit, undefined)
  assert.equal((await runRows(task.id)).length, 0)
  assert.equal(await next(task.id), SLOT)
  assert.equal((await take(laptop, SLOT)).deliveries.length, 1)
})

test("a due slot gets one run, even when two computers ask for work at once", async () => {
  const { pair, laptop, create, runRows, next, take } = await setup()
  const task = await create()
  assert.equal(task.nextRunAt, SLOT)
  await take(laptop, SLOT - 1)
  assert.equal((await runRows(task.id)).length, 0)

  const office = await pair("Office")
  const claims = await Promise.all([take(laptop, SLOT + 5), take(office, SLOT + 5)])
  assert.equal(claims.flatMap(claim => claim.deliveries).length, 1)
  const [run, ...others] = await runRows(task.id)
  assert.equal(others.length, 0)
  assert.deepEqual([run!.replayKey, run!.outcome, run!.state, run!.at, run!.payload], [`schedule:${SLOT}`, "accepted", "claimed", SLOT + 5, null])
  assert.equal(await next(task.id), SLOT + 3_600_000)
  await take(laptop, SLOT + 10)
  assert.equal((await runRows(task.id)).length, 1)
})

test("a run queued before a crash is not queued again, and the slot still advances", async () => {
  const { db, laptop, create, runRows, next, take } = await setup()
  const task = await create()
  // The insert landed and the advance did not.
  await db.insert(webhookDeliveries).values({ id: "wd_crashed", webhookId: task.id, at: SLOT, outcome: "accepted", state: "queued", replayKey: `schedule:${SLOT}` })
  await take(laptop, SLOT + 60_000)
  assert.deepEqual((await runRows(task.id)).map(run => run.id), ["wd_crashed"])
  assert.equal(await next(task.id), SLOT + 3_600_000)
})

test("missed slots catch up with one run and the next slot after now", async () => {
  const { laptop, create, runRows, next, take } = await setup()
  const task = await create()
  const now = SLOT + 30 * 3_600_000 + 15 * 60_000
  await take(laptop, now)
  const rows = await runRows(task.id)
  assert.deepEqual(rows.map(run => [run.replayKey, run.at]), [[`schedule:${SLOT}`, now]])
  assert.equal(await next(task.id), SLOT + 31 * 3_600_000)
})

test("a task for one computer starts only when that computer asks for work", async () => {
  const { pair, create, runRows, take } = await setup()
  const office = await pair("Office")
  const task = await create({ machineId: office.id })
  const laptop = await pair("Other")
  await take(laptop, SLOT + 1)
  assert.equal((await runRows(task.id)).length, 0)
  await take(office, SLOT + 1)
  assert.equal((await runRows(task.id)).length, 1)
})

test("pausing stops runs, resuming counts from now, and run now leaves the schedule alone", async () => {
  const { db, ws, laptop, create, update, runRows, next, take } = await setup()
  const task = await create()
  const paused = await update(task.id, { enabled: false }, T0 + 1000)
  assert.deepEqual([paused.enabled, paused.nextRunAt, paused.schedule], [false, null, schedule(hourly)])
  await take(laptop, SLOT + 7 * 86_400_000)
  assert.equal((await runRows(task.id)).length, 0)
  await assert.rejects(runTask(db, "owner", ws.id, task.id), { status: 409 })

  const resumeAt = SLOT + 7 * 86_400_000 + 10 * 60_000
  assert.equal((await update(task.id, { enabled: true }, resumeAt)).nextRunAt, SLOT + 7 * 86_400_000 + 3_600_000)
  // Saving an enabled task without a new schedule keeps its slot.
  assert.equal((await update(task.id, { name: "Renamed", enabled: true }, resumeAt + 1000)).nextRunAt, SLOT + 7 * 86_400_000 + 3_600_000)
  const daily = await update(task.id, { schedule: { every: "day", at: "06:00", timeZone: "UTC" } }, resumeAt)
  assert.equal(daily.nextRunAt, at("2026-01-23T06:00:00Z"))

  const before = await next(task.id)
  const manual = await runTask(db, "owner", ws.id, task.id, resumeAt + 5000)
  const [row] = await runRows(task.id)
  assert.deepEqual([row!.id, row!.replayKey, row!.state, row!.at], [manual.id, null, "queued", resumeAt + 5000])
  assert.equal(await next(task.id), before)
  await assert.rejects(runTask(db, "stranger", ws.id, task.id), { status: 404 })
})

test("tasks and webhooks share a table and never show up as each other", async () => {
  const { db, ws, create, update } = await setup()
  const task = await create()
  const hook = await createWebhook(db, "owner", v.parse(WebhookBody, { id: ws.id, name: "Hook", prompt: "Look.", provider: "codex", model: "gpt-6.3", project: "everyplace" }))
  assert.deepEqual((await listWebhooks(db, "owner", ws.id)).webhooks.map(row => row.id), [hook.id])
  assert.deepEqual((await listTasks(db, "owner", ws.id)).tasks.map(row => row.id), [task.id])
  await assert.rejects(update(hook.id, { name: "Nope" }, T0), { status: 404 })
  await assert.rejects(deleteTask(db, "owner", ws.id, hook.id), { status: 404 })
  await assert.rejects(setWebhookEnabled(db, "owner", { id: ws.id, webhookId: task.id, enabled: false }), { status: 404 })
  await assert.rejects(deleteWebhook(db, "owner", ws.id, task.id), { status: 404 })

  // Even with a token whose hash matches, the public URL treats a task as missing.
  const token = "whk_" + "a".repeat(43)
  await db.update(webhooks).set({ tokenHash: await sha256(token) }).where(eq(webhooks.id, task.id))
  const request = new Request("https://example.org/api/hooks/x", { method: "POST", body: "{}" })
  await assert.rejects(receiveWebhook(db, { id: task.id, token }, request), { status: 404 })
  assert.deepEqual(await db.select().from(webhookDeliveries), [])

  await assert.rejects(listTasks(db, "stranger", ws.id), { status: 404 })
  assert.deepEqual(await deleteTask(db, "owner", ws.id, task.id), { id: task.id, removed: true })
})

test("a computer claims and reports a scheduled run like any delivery", async () => {
  const { db, ws, laptop, create, runRows, next } = await setup()
  const task = await create({ machineId: laptop.id, options: { effort: "high" } })
  const slot = Date.now() - 60_000
  await db.update(webhooks).set({ nextRunAt: slot }).where(eq(webhooks.id, task.id))
  // The sync poll says something is waiting and queues nothing: a computer that takes no runs must not use up the slot.
  assert.equal((await deviceSync(db, laptop, { since: -1, applied: -1 })).hooks, true)
  // Nor does a computer without a runner for this provider.
  assert.deepEqual((await claimDeliveriesFromToken(db, byId(laptop), { t3: false, claude: false, codex: true })).deliveries, [])
  assert.deepEqual([(await runRows(task.id)).length, await next(task.id)], [0, slot])
  const { deliveries: [claimed, ...rest] } = await claimDeliveriesFromToken(db, byId(laptop), runners)
  assert.equal(rest.length, 0)
  assert.deepEqual(claimed, {
    ...claimed, webhook: { id: task.id, name: "Morning review" }, task: true, payload: "", prompt: "Review open pull requests.",
    provider: "claudeAgent", options: { effort: "high" },
  })
  assert.deepEqual(await reportDeliveryFromToken(db, byId(laptop), { action: "report", id: claimed!.id, status: "started", runner: "t3", sessionId: "thread-1" }), { recorded: true })
  assert.deepEqual(await reportDeliveryFromToken(db, byId(laptop), { action: "report", id: claimed!.id, status: "finished" }), { recorded: true })

  const [listed] = (await listTasks(db, "owner", ws.id)).tasks
  assert.ok(listed!.nextRunAt! > Date.now())
  const [run] = listed!.runs
  assert.deepEqual(
    [run!.id, run!.state, run!.machineId, run!.runner, run!.sessionId, typeof run!.scheduledFor, typeof run!.finishedAt],
    [claimed!.id, "finished", laptop.id, "t3", "thread-1", "number", "number"],
  )
  assert.equal("hooks" in await deviceSync(db, laptop, { since: -1, applied: -1 }), false)
})

test("the task list keeps the last 12 runs of each task", async () => {
  const { db, ws, create } = await setup()
  const [first, second] = [await create(), await create({ name: "Second" }, T0 + 1)]
  for (let i = 0; i < 15; i++) await runTask(db, "owner", ws.id, first.id, T0 + i)
  await runTask(db, "owner", ws.id, second.id, T0)
  const { tasks } = await listTasks(db, "owner", ws.id)
  assert.deepEqual(tasks.map(task => task.runs.length), [12, 1])
  assert.deepEqual(tasks[0]!.runs.map(run => run.at), Array.from({ length: 12 }, (_, i) => T0 + 14 - i))
  assert.equal(tasks[0]!.runs[0]!.scheduledFor, null)
})

test("concurrent task updates keep both changes when one replaces the merge target", async () => {
  const { db, ws, create, update } = await setup()
  const task = await create()
  await update(task.id, { name: "Review" }, T0 + 1)
  await Promise.all([
    update(task.id, { prompt: "Review changes" }, T0 + 2),
    update(task.id, { enabled: false }, T0 + 3),
  ])

  const rows = await db.select().from(history).where(eq(history.workspaceId, ws.id))
  const edits = rows.filter(row => row.type === "task.updated")
  assert.deepEqual(edits.flatMap(row => row.data.fields).sort(), ["enabled", "name", "prompt"])
  const [usage] = await db.select().from(historyUsage).where(eq(historyUsage.workspaceId, ws.id))
  assert.equal(usage!.rows, rows.length)
  assert.equal(usage!.bytes, rows.reduce((sum, row) => sum + row.bytes, 0))
})

test("listTasks returns the top 12 runs per task across edge cases without a full window sort", async () => {
  const logged: { sql: string; params: unknown[] }[] = []
  const db = testDb({ logQuery(sql, params) { logged.push({ sql, params }) } })
  const [ws, otherWs] = await privateWorkspaces(db, "owner")
  const laptop = await machineFromToken(db, "Bearer " + (await pairComputer(db, "owner", ws!.id, "Laptop")).token)
  const make = (workspaceId: string, name: string, offset: number) => createTask(db, "owner", v.parse(TaskBody, {
    id: workspaceId, name, prompt: "Check.", provider: "claudeAgent", model: "claude-sonnet-5-5",
    project: "everyplace", schedule: hourly,
  }), T0 + offset)

  const zero = await make(ws!.id, "Zero runs", 0)
  const few = await make(ws!.id, "Few runs", 1)
  const exact = await make(ws!.id, "Exact 12", 2)
  const boundary = await make(ws!.id, "Across 14d", 3)
  const tied = await make(ws!.id, "Tied times", 4)
  const otherTask = await make(otherWs!.id, "Other workspace", 5)
  const hook = await createWebhook(db, "owner", v.parse(WebhookBody, {
    id: ws!.id, name: "Plain hook", prompt: "Look.", provider: "codex", model: "gpt-6.3", project: "everyplace",
  }))

  const day = 86_400_000
  const seed: (typeof webhookDeliveries.$inferInsert)[] = []
  for (let i = 0; i < 5; i++) {
    seed.push({ id: `wd_few_${i}`, webhookId: few.id, at: T0 + i * 1000, outcome: "accepted", state: "finished", replayKey: i % 2 === 0 ? `schedule:${T0 + i * 1000}` : null, machineId: laptop.id, runner: "t3", sessionId: `s_${i}`, detail: `d_${i}`, claimedAt: T0 + i * 1000 + 10, finishedAt: T0 + i * 1000 + 50 })
  }
  for (let i = 0; i < 12; i++) {
    seed.push({ id: `wd_exact_${i}`, webhookId: exact.id, at: T0 + i * 1000, outcome: "accepted", state: "finished" })
  }
  // 6 runs within 14 days and 12 older runs across the 14-day boundary: top 12 must span both sides.
  for (let i = 0; i < 18; i++) {
    const atMs = i < 12 ? T0 - (26 - i) * day : T0 - (6 - (i - 12)) * day
    seed.push({ id: `wd_bound_${String(i).padStart(2, "0")}`, webhookId: boundary.id, at: atMs, outcome: "accepted", state: "finished", replayKey: `schedule:${atMs}` })
  }
  // 20 runs with identical timestamps + 2 newer runs: must keep both newer runs and 10 of the tied runs.
  for (let i = 0; i < 20; i++) {
    seed.push({ id: `wd_tie_${String(i).padStart(2, "0")}`, webhookId: tied.id, at: T0 + 5000, outcome: "accepted", state: "finished" })
  }
  seed.push({ id: "wd_tie_new_1", webhookId: tied.id, at: T0 + 6000, outcome: "accepted", state: "finished" })
  seed.push({ id: "wd_tie_new_2", webhookId: tied.id, at: T0 + 7000, outcome: "accepted", state: "queued" })
  // Non-task webhook deliveries and another workspace's task runs must not appear.
  for (let i = 0; i < 15; i++) {
    seed.push({ id: `wd_hook_${i}`, webhookId: hook.id, at: T0 + i * 1000, outcome: "accepted", state: "finished" })
    seed.push({ id: `wd_other_${i}`, webhookId: otherTask.id, at: T0 + i * 1000, outcome: "accepted", state: "finished" })
  }
  await db.insert(webhookDeliveries).values(seed)

  logged.length = 0
  const { tasks } = await listTasks(db, "owner", ws!.id)
  assert.deepEqual(tasks.map(t => t.id), [zero.id, few.id, exact.id, boundary.id, tied.id])
  assert.deepEqual(tasks.map(t => t.runs.length), [0, 5, 12, 12, 12])

  // Check field mapping and no leaked internal keys (taskId, rank, replayKey).
  const firstFew = tasks[1]!.runs[0]!
  assert.deepEqual(firstFew, {
    id: "wd_few_4", at: T0 + 4000, outcome: "accepted", state: "finished", machineId: laptop.id,
    runner: "t3", sessionId: "s_4", detail: "d_4", claimedAt: T0 + 4010, finishedAt: T0 + 4050, scheduledFor: T0 + 4000,
  })
  assert.equal(tasks[1]!.runs[1]!.scheduledFor, null)

  // Boundary task returns 6 recent + 6 oldest-above-cutoff runs in strictly descending order.
  assert.deepEqual(tasks[3]!.runs.map(r => r.id), Array.from({ length: 12 }, (_, i) => `wd_bound_${String(17 - i).padStart(2, "0")}`))
  assert.deepEqual(tasks[3]!.runs.map(r => r.scheduledFor), tasks[3]!.runs.map(r => r.at))

  // Tied task puts the two newer runs first, followed by 10 tied runs, with no duplicates.
  assert.deepEqual(tasks[4]!.runs.slice(0, 2).map(r => r.id), ["wd_tie_new_2", "wd_tie_new_1"])
  assert.equal(new Set(tasks[4]!.runs.map(r => r.id)).size, 12)
  assert.ok(tasks[4]!.runs.slice(2).every(r => r.at === T0 + 5000))

  // EXPLAIN QUERY PLAN uses webhook_deliveries_webhook_at_idx as a covering index and seeks by rowid without row_number().
  // The only sort is over the 12 rows already picked for a task, which keeps tied runs in the order they were stored.
  const runsQuery = logged.find(q => q.sql.includes('"webhook_deliveries"'))!
  assert.ok(!/row_number/i.test(runsQuery.sql), runsQuery.sql)
  const plan = (db.$client.prepare(`EXPLAIN QUERY PLAN ${runsQuery.sql}`).all(...runsQuery.params as string[]) as { detail: string }[]).map(r => r.detail).join(" | ")
  assert.match(plan, /USING COVERING INDEX webhook_deliveries_webhook_at_idx/, plan)
  assert.match(plan, /USING INTEGER PRIMARY KEY \(rowid=\?\)/, plan)
  assert.ok(!plan.replace(/SCAN \(subquery-\d+\) \| USE TEMP B-TREE FOR ORDER BY/, "").includes("TEMP B-TREE"), plan)
  assert.ok(!plan.includes("SCAN webhook_deliveries"), plan)
})

test("create and partial task edits validate the resulting agent and worktree settings", async () => {
  const { create, update } = await setup()
  await assert.rejects(create({ worktreeBase: "main", project: "" }), /worktree needs a project/)
  await assert.rejects(create({ provider: "" }), /both provider and model/)
  const task = await create({ worktreeBase: "main" })
  await assert.rejects(update(task.id, { project: "" }, T0), /worktree needs a project/)
  await assert.rejects(update(task.id, { model: "" }, T0), /both provider and model/)
  const saved = await update(task.id, { worktreeBase: null, project: "", provider: "", model: "" }, T0)
  assert.equal(saved.project, "")
})

test("a copied task starts with a name the server takes, whatever the length of the original", () => {
  const form = component("TaskForm.vue", { reactive }, { "../../../shared/schedule": schedules, "../../utils/deliveries": deliveries }, false) as {
    setup: (props: object, context: object) => { form: { name: string } }
  }
  for (const length of [1, 75, 76, 80]) {
    const task = { name: "n".repeat(length), schedule: { every: "day", at: "09:00", days: [1], timeZone: "UTC" }, options: {} }
    const { name } = form.setup({ task, mode: "duplicate", machines: [] }, { emit() {}, expose() {} }).form
    assert.match(name, /^n+ copy$/)
    assert.ok(v.is(TaskBody.entries.name, name), `${length} characters`)
  }
})
