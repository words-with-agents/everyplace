import { createHash } from "node:crypto"
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { HTTPError } from "h3"
import * as v from "valibot"
import { nextRun, Schedule } from "../../shared/schedule.ts"
import { everyplaceMachines, everyplaceWorkspaces, webhookDeliveries as deliveries, webhooks } from "../databases/default/everyplace.ts"
import { batchQueries, type Db, etagMatches, newId, ownWorkspaceQuery, withBatchTargetCheck } from "./everyplace.ts"
import { sha256 } from "./tokens.ts"
import { WorkspaceParams } from "./everyplace-schemas.ts"
import { deliveryVersions, deliveryVersionsSql, validateRunSettings, WebhookBody, WebhookParams } from "./webhooks.ts"

export const TASKS_CACHE_CONTROL = "private, no-cache"

// A scheduled task is a `webhooks` row with a schedule. Its runs are webhook deliveries without a payload, so
// computers claim and report them like any other delivery. `claimDeliveriesFromToken` queues a due run when a computer asks for work.

const RUNS_LISTED = 12

const setting = WebhookBody.entries
export const TaskParams = v.strictObject({ ...WorkspaceParams.entries, taskId: WebhookParams.entries.webhookId })
export const TaskBody = v.strictObject({
  ...v.pick(WebhookBody, ["id", "name", "prompt", "provider", "model", "options", "project", "worktreeBase", "machineId"]).entries,
  schedule: Schedule,
})
/** Every field is optional. `machineId: null` means any computer with quota and `worktreeBase: null` clears it. */
export const TaskUpdate = v.strictObject({
  ...TaskParams.entries,
  name: v.optional(setting.name),
  prompt: v.optional(setting.prompt),
  provider: v.optional(setting.provider.wrapped),
  model: v.optional(setting.model.wrapped),
  options: v.optional(setting.options.wrapped),
  project: v.optional(setting.project.wrapped),
  worktreeBase: v.optional(v.nullable(setting.worktreeBase.wrapped)),
  machineId: v.optional(v.nullable(setting.machineId.wrapped)),
  schedule: v.optional(Schedule),
  enabled: v.optional(v.boolean()),
})
export const TaskEnabled = v.strictObject({ ...TaskParams.entries, enabled: v.boolean() })

const taskColumns = {
  id: webhooks.id, name: webhooks.name, enabled: webhooks.enabled, prompt: webhooks.prompt, schedule: webhooks.schedule,
  nextRunAt: webhooks.nextRunAt, provider: webhooks.provider, model: webhooks.model, options: webhooks.options,
  project: webhooks.project, worktreeBase: webhooks.worktreeBase, machineId: webhooks.machineId,
  anyComputer: webhooks.anyComputer, createdAt: webhooks.createdAt,
}

const notFound = () => new HTTPError({ status: 404, message: "No profile with that id." })
const missing = () => new HTTPError({ status: 404, message: "No task with that id." })
const tasksIn = (workspaceId: string) => and(eq(webhooks.workspaceId, workspaceId), isNotNull(webhooks.schedule))
const taskMatch = (workspaceId: string, taskId: string) => and(eq(webhooks.id, taskId), tasksIn(workspaceId))

function assertTargetMachine(target: { skillsOnly: boolean } | undefined) {
  if (!target) throw new HTTPError({ status: 404, message: "No computer with that id in this profile." })
  if (target.skillsOnly) throw new HTTPError({ status: 409, message: "This computer syncs skills only." })
}

export async function createTask(db: Db, userId: string, body: v.InferOutput<typeof TaskBody>, now = Date.now(), by: Actor = OWNER) {
  validateRunSettings(body)
  const { id: workspaceId, machineId, schedule, ...settings } = body
  const id = newId("wh_")
  const nextRunAt = nextRun(schedule, now)
  const worktreeBase = settings.worktreeBase ?? null
  const targetMachineId = machineId ?? null
  const anyComputer = !machineId
  const tokenHash = await sha256(crypto.randomUUID())
  const machineGuard = machineId
    ? sql`AND EXISTS (SELECT 1 FROM ${everyplaceMachines} WHERE ${everyplaceMachines.id} = ${machineId} AND ${everyplaceMachines.workspaceId} = ${workspaceId} AND ${everyplaceMachines.skillsOnly} = 0)`
    : sql``
  const { owned, target, result: inserted } = await withBatchTargetCheck(db, userId, workspaceId, machineId, d =>
    withHistory(
      d,
      () => db.all<{ id: string }>(sql`
        INSERT INTO ${webhooks} (id, workspace_id, name, token_hash, enabled, prompt, provider, model, options, project, worktree_base, machine_id, any_computer, filters, max_per_hour, max_age_seconds, created_at, schedule, next_run_at)
        SELECT ${id}, ${workspaceId}, ${settings.name}, ${tokenHash}, 1, ${settings.prompt}, ${settings.provider}, ${settings.model}, ${JSON.stringify(settings.options)}, ${settings.project}, ${worktreeBase}, ${targetMachineId}, ${anyComputer ? 1 : 0}, ${"[]"}, 20, 3600, ${now}, ${JSON.stringify(schedule)}, ${nextRunAt}
        WHERE EXISTS (SELECT 1 FROM ${everyplaceWorkspaces} WHERE ${everyplaceWorkspaces.id} = ${workspaceId} AND ${everyplaceWorkspaces.userId} = ${userId}) ${machineGuard}
        RETURNING id
      `),
      { workspaceId, type: "task.created", data: {}, subject: `task:${id}`, label: settings.name, machineId, at: now },
      by,
    ),
  )
  if (!owned) throw notFound()
  if (machineId) assertTargetMachine(target)
  if (!inserted[0]) throw notFound()
  return {
    id,
    name: settings.name,
    enabled: true,
    prompt: settings.prompt,
    schedule,
    nextRunAt,
    provider: settings.provider,
    model: settings.model,
    options: settings.options,
    project: settings.project,
    worktreeBase,
    machineId: targetMachineId,
    anyComputer,
    createdAt: now,
  }
}

const taskMetaColumns = {
  id: webhooks.id,
  rowVersion: webhooks.rowVersion,
  machineId: webhooks.machineId,
  enabled: webhooks.enabled,
  nextRunAt: webhooks.nextRunAt,
  createdAt: webhooks.createdAt,
}

type TaskMetaRow = Pick<typeof webhooks.$inferSelect, keyof typeof taskMetaColumns>

function taskRowsQuery(db: Db, workspaceId: string) {
  return db.select(taskColumns).from(webhooks).where(tasksIn(workspaceId)).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
}

function taskRowsWithVersionQuery(db: Db, workspaceId: string) {
  return db.select({ ...taskColumns, rowVersion: webhooks.rowVersion }).from(webhooks).where(tasksIn(workspaceId)).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
}

function taskMetaRowsQuery(db: Db, workspaceId: string) {
  return db.select(taskMetaColumns).from(webhooks).where(tasksIn(workspaceId)).orderBy(asc(webhooks.createdAt), asc(webhooks.id))
}

function topTaskRunsSubquery(db: Db) {
  const recent = alias(deliveries, "recent")
  return db.select({ rowid: sql`"recent"."rowid"`.as("id") }).from(recent)
    .where(eq(recent.webhookId, webhooks.id))
    .orderBy(desc(recent.at))
    .limit(RUNS_LISTED)
}

function taskRunsQuery(db: Db, workspaceId: string) {
  const topRuns = topTaskRunsSubquery(db)
  return db.select({
    id: deliveries.id, taskId: deliveries.webhookId, at: deliveries.at, replayKey: deliveries.replayKey,
    outcome: deliveries.outcome, state: deliveries.state, machineId: deliveries.machineId, runner: deliveries.runner,
    sessionId: deliveries.sessionId, detail: deliveries.detail, claimedAt: deliveries.claimedAt, finishedAt: deliveries.finishedAt,
  }).from(webhooks)
    // These cross joins fix the order: tasks, their newest runs, then each run by rowid. With `rowid IN (...)`, statistics
    // from when the table was small made SQLite read the whole table for every task. Sorting by rowid keeps tied runs in order.
    .crossJoin(sql`json_each((SELECT json_group_array("id") FROM (SELECT "id" FROM (${topRuns}) ORDER BY "id"))) AS "top"`)
    .crossJoin(deliveries)
    .where(and(sql`${deliveries}."rowid" = "top"."value"`, tasksIn(workspaceId)))
}

function taskRunSummaryQuery(db: Db, workspaceId: string) {
  const topRuns = topTaskRunsSubquery(db)
  return db.select({
    taskId: webhooks.id,
    versions: deliveryVersionsSql(deliveries, sql`${deliveries.claimedAt}`),
  }).from(webhooks)
    .crossJoin(sql`json_each((SELECT json_group_array("id") FROM (SELECT "id" FROM (${topRuns}) ORDER BY "id"))) AS "top"`)
    .crossJoin(deliveries)
    .where(and(sql`${deliveries}."rowid" = "top"."value"`, tasksIn(workspaceId)))
    .groupBy(webhooks.id)
    .orderBy(asc(webhooks.id))
}

function summarizeTaskRuns(runs: Awaited<ReturnType<typeof taskRunsQuery>>) {
  return [...Map.groupBy(runs, run => run.taskId)]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([taskId, rows]) => ({ taskId, versions: deliveryVersions(rows) }))
}

function formatTasksEtag(
  workspaceId: string,
  rows: readonly TaskMetaRow[],
  summaries: ReturnType<typeof summarizeTaskRuns>,
) {
  const hash = createHash("sha256")
  hash.update(workspaceId)
  hash.update("\0")
  for (const t of rows) {
    hash.update(`\x1e${t.id}\x1f${t.rowVersion}\x1f${t.enabled ? 1 : 0}\x1f${t.nextRunAt ?? ""}\x1f${t.machineId ?? ""}\x1f${t.createdAt}`)
  }
  hash.update("\0")
  hash.update(JSON.stringify(summaries))
  return `W/"${hash.digest("hex")}"`
}

function buildTaskList(
  rows: readonly (Awaited<ReturnType<typeof taskRowsQuery>>[number] & { rowVersion?: number })[],
  runs: Awaited<ReturnType<typeof taskRunsQuery>>,
) {
  const byTask = Map.groupBy(runs, run => run.taskId)
  return {
    tasks: rows.map(({ rowVersion: _rowVersion, ...task }) => ({
      ...task,
      // `scheduledFor` is the slot a run belongs to, and null for a run started by hand.
      runs: (byTask.get(task.id) ?? [])
        .toSorted((a, b) => b.at - a.at)
        .map(({ taskId: _taskId, replayKey, ...run }) => ({
          ...run, scheduledFor: replayKey?.startsWith("schedule:") ? Number(replayKey.slice(9)) : null,
        })),
    })),
  }
}

export type ListTasksResponse =
  | { status: 304; etag: string }
  | { status: 200; etag: string; body: ReturnType<typeof buildTaskList> }

export async function listTasksResponse(
  db: Db,
  userId: string,
  workspaceId: string,
  ifNoneMatch?: string | null,
): Promise<ListTasksResponse> {
  if (ifNoneMatch) {
    const [owned, metaRows, summaries] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => taskMetaRowsQuery(db, workspaceId),
      () => taskRunSummaryQuery(db, workspaceId),
    ] as const)
    if (!owned[0]) throw notFound()
    const etag = formatTasksEtag(workspaceId, metaRows, summaries)
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
    const [freshRows, freshRuns] = await batchQueries(db, [
      () => taskRowsWithVersionQuery(db, workspaceId),
      () => taskRunsQuery(db, workspaceId),
    ] as const)
    const freshEtag = formatTasksEtag(workspaceId, freshRows, summarizeTaskRuns(freshRuns))
    return { status: 200, etag: freshEtag, body: buildTaskList(freshRows, freshRuns) }
  }
  const [owned, rows, runs] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => taskRowsWithVersionQuery(db, workspaceId),
    () => taskRunsQuery(db, workspaceId),
  ] as const)
  if (!owned[0]) throw notFound()
  const etag = formatTasksEtag(workspaceId, rows, summarizeTaskRuns(runs))
  return { status: 200, etag, body: buildTaskList(rows, runs) }
}

export async function listTasks(db: Db, userId: string, workspaceId: string) {
  const [owned, rows, runs] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => taskRowsQuery(db, workspaceId),
    () => taskRunsQuery(db, workspaceId),
  ] as const)
  if (!owned[0]) throw notFound()
  return buildTaskList(rows, runs)
}

export async function updateTask(db: Db, userId: string, input: v.InferOutput<typeof TaskUpdate>, now = Date.now(), by: Actor = OWNER) {
  const { id: workspaceId, taskId, machineId, schedule, enabled, ...settings } = input
  const ownedWhere = taskMatch(workspaceId, taskId)
  const selectTask = () => db.select({
    name: webhooks.name, schedule: webhooks.schedule, enabled: webhooks.enabled,
    provider: webhooks.provider, model: webhooks.model, project: webhooks.project, worktreeBase: webhooks.worktreeBase,
    rowVersion: webhooks.rowVersion,
  }).from(webhooks).where(ownedWhere)
  let owned: { id: string }[]
  let tasks: Awaited<ReturnType<typeof selectTask>>
  let targets: { skillsOnly: boolean }[] = []
  if (machineId) {
    ;[owned, tasks, targets] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      selectTask,
      () => db.select({ skillsOnly: everyplaceMachines.skillsOnly }).from(everyplaceMachines)
        .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId))),
    ] as const)
  } else {
    ;[owned, tasks] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      selectTask,
    ] as const)
  }
  if (!owned[0]) throw notFound()
  const task = tasks[0]
  if (!task) throw missing()
  if (machineId) assertTargetMachine(targets[0])
  validateRunSettings({
    provider: settings.provider ?? task.provider, model: settings.model ?? task.model, project: settings.project ?? task.project,
    worktreeBase: settings.worktreeBase === undefined ? task.worktreeBase : settings.worktreeBase,
  })
  // Only edits that depend on the other half of a pair need a concurrency guard.
  const dependsOnStored = (settings.provider === undefined) !== (settings.model === undefined)
    || (settings.project === "" && settings.worktreeBase === undefined)
    || (!!settings.worktreeBase && settings.project === undefined)
  const active = enabled ?? task.enabled
  // A paused task has no next run. Resuming counts from now, so a paused week does not fire at once.
  const nextRunAt = !active ? null : schedule || !task.enabled ? nextRun(schedule ?? task.schedule!, now) : undefined
  const fields = Object.entries(input).filter(([key, value]) => key !== "id" && key !== "taskId" && value !== undefined).map(([key]) => key)
  const [saved] = await withHistory(db, () => db.update(webhooks).set({
    ...settings, schedule, enabled: active, nextRunAt,
    ...(machineId !== undefined && { machineId, anyComputer: machineId === null }),
  }).where(dependsOnStored ? and(ownedWhere, eq(webhooks.rowVersion, task.rowVersion)) : ownedWhere).returning(taskColumns), { workspaceId, type: "task.updated", data: { fields }, subject: `task:${taskId}`, label: settings.name ?? task.name, at: now }, by)
  if (!saved) throw new HTTPError({ status: 409, message: "The task changed. Reload it and try again." })
  return saved
}

/** Queues one run now. The schedule and the next run stay as they are. */
export async function runTask(db: Db, userId: string, workspaceId: string, taskId: string, now = Date.now(), by: Actor = OWNER) {
  const [owned, tasks] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ name: webhooks.name, enabled: webhooks.enabled }).from(webhooks).where(taskMatch(workspaceId, taskId)),
  ] as const)
  if (!owned[0]) throw notFound()
  const task = tasks[0]
  if (!task) throw missing()
  // Computers only claim runs of enabled tasks, so this run would wait and expire.
  if (!task.enabled) throw new HTTPError({ status: 409, message: "Resume the task to run it." })
  const id = newId("wd_")
  await withHistory(db, () => db.insert(deliveries).values({ id, webhookId: taskId, at: now, outcome: "accepted", state: "queued" }),
    { workspaceId, type: "task.run.requested", data: {}, subject: `task:${taskId}`, label: task.name, at: now }, by)
  return { id, at: now }
}

export async function deleteTask(db: Db, userId: string, workspaceId: string, taskId: string, by: Actor = OWNER) {
  const ownedWhere = taskMatch(workspaceId, taskId)
  const [owned, tasks] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ name: webhooks.name }).from(webhooks).where(ownedWhere),
  ] as const)
  if (!owned[0]) throw notFound()
  const task = tasks[0]
  if (!task) throw missing()
  const [removed] = await withHistory(db, () => db.delete(webhooks).where(ownedWhere).returning({ id: webhooks.id }),
    { workspaceId, type: "task.deleted", data: {}, subject: `task:${taskId}`, label: task.name }, by)
  if (!removed) throw missing()
  return { id: removed.id, removed: true }
}
