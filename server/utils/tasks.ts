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
import { WebhookBody, WebhookParams } from "./webhooks.ts"

export const TASKS_CACHE_CONTROL = "private, no-cache"
const utf8Encoder = new TextEncoder()
const utf8Bytes = (value: string | null) => value ? utf8Encoder.encode(value).byteLength : 0
const runnerCode = (runner: "t3" | "claude" | "codex" | null) => runner === "t3" ? 1 : runner === "claude" ? 2 : runner === "codex" ? 3 : 0

// A scheduled task is a `webhooks` row with a schedule. Its runs are webhook deliveries without a payload, so
// computers claim and report them like any other delivery. `claimDeliveries` queues a due run when a computer asks for work.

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
  provider: v.optional(setting.provider),
  model: v.optional(setting.model),
  options: v.optional(setting.options.wrapped),
  project: v.optional(setting.project),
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

interface TaskRunSummary {
  taskId: string
  total: number
  minId: string
  maxId: string
  maxAt: number
  sumAt: string
  maxClaimedAt: number
  sumClaimedAt: string
  maxFinishedAt: number
  sumFinishedAt: string
  queuedCount: number
  claimedCount: number
  startedCount: number
  finishedCount: number
  failedCount: number
  expiredCount: number
  machineCount: number
  detailLen: number
  sessionLen: number
  runnerSum: number
}

function taskRowsQuery(db: Db, workspaceId: string) {
  return db.select(taskColumns).from(webhooks).where(tasksIn(workspaceId)).orderBy(asc(webhooks.createdAt))
}

function topTaskRunsSubquery(db: Db) {
  const recent = alias(deliveries, "recent")
  return db.select({ rowid: sql`"recent"."rowid"` }).from(recent)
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
    .innerJoin(deliveries, sql`${deliveries}."rowid" in (${topRuns})`)
    .where(tasksIn(workspaceId))
}

function taskRunSummaryQuery(db: Db, workspaceId: string) {
  const topRuns = topTaskRunsSubquery(db)
  return db.select({
    taskId: webhooks.id,
    total: sql<number>`count(${deliveries.id})`.mapWith(Number).as("total"),
    minId: sql<string>`coalesce(min(${deliveries.id}), '')`.as("min_id"),
    maxId: sql<string>`coalesce(max(${deliveries.id}), '')`.as("max_id"),
    maxAt: sql<number>`coalesce(max(${deliveries.at}), 0)`.mapWith(Number).as("max_at"),
    sumAt: sql<string>`cast(coalesce(sum(${deliveries.at}), 0) as text)`.as("sum_at"),
    maxClaimedAt: sql<number>`coalesce(max(${deliveries.claimedAt}), 0)`.mapWith(Number).as("max_claimed_at"),
    sumClaimedAt: sql<string>`cast(coalesce(sum(${deliveries.claimedAt}), 0) as text)`.as("sum_claimed_at"),
    maxFinishedAt: sql<number>`coalesce(max(${deliveries.finishedAt}), 0)`.mapWith(Number).as("max_finished_at"),
    sumFinishedAt: sql<string>`cast(coalesce(sum(${deliveries.finishedAt}), 0) as text)`.as("sum_finished_at"),
    queuedCount: sql<number>`coalesce(sum(case when ${deliveries.state} = 'queued' then 1 else 0 end), 0)`.mapWith(Number).as("queued_count"),
    claimedCount: sql<number>`coalesce(sum(case when ${deliveries.state} = 'claimed' then 1 else 0 end), 0)`.mapWith(Number).as("claimed_count"),
    startedCount: sql<number>`coalesce(sum(case when ${deliveries.state} = 'started' then 1 else 0 end), 0)`.mapWith(Number).as("started_count"),
    finishedCount: sql<number>`coalesce(sum(case when ${deliveries.state} = 'finished' then 1 else 0 end), 0)`.mapWith(Number).as("finished_count"),
    failedCount: sql<number>`coalesce(sum(case when ${deliveries.state} = 'failed' then 1 else 0 end), 0)`.mapWith(Number).as("failed_count"),
    expiredCount: sql<number>`coalesce(sum(case when ${deliveries.outcome} = 'expired' then 1 else 0 end), 0)`.mapWith(Number).as("expired_count"),
    machineCount: sql<number>`count(${deliveries.machineId})`.mapWith(Number).as("machine_count"),
    detailLen: sql<number>`coalesce(sum(length(cast(${deliveries.detail} as blob))), 0)`.mapWith(Number).as("detail_len"),
    sessionLen: sql<number>`coalesce(sum(length(cast(${deliveries.sessionId} as blob))), 0)`.mapWith(Number).as("session_len"),
    runnerSum: sql<number>`coalesce(sum(case when ${deliveries.runner} = 't3' then 1 when ${deliveries.runner} = 'claude' then 2 when ${deliveries.runner} = 'codex' then 3 else 0 end), 0)`.mapWith(Number).as("runner_sum"),
  }).from(webhooks)
    .innerJoin(deliveries, sql`${deliveries}."rowid" in (${topRuns})`)
    .where(tasksIn(workspaceId))
    .groupBy(webhooks.id)
    .orderBy(asc(webhooks.id))
}

function summarizeTaskRuns(runs: Awaited<ReturnType<typeof taskRunsQuery>>): TaskRunSummary[] {
  const byTask = new Map<string, {
    total: number
    minId: string
    maxId: string
    maxAt: number
    sumAt: bigint
    maxClaimedAt: number
    sumClaimedAt: bigint
    maxFinishedAt: number
    sumFinishedAt: bigint
    queuedCount: number
    claimedCount: number
    startedCount: number
    finishedCount: number
    failedCount: number
    expiredCount: number
    machineCount: number
    detailLen: number
    sessionLen: number
    runnerSum: number
  }>()
  for (const run of runs) {
    let entry = byTask.get(run.taskId)
    if (!entry) {
      entry = {
        total: 0, minId: "", maxId: "", maxAt: 0, sumAt: 0n, maxClaimedAt: 0, sumClaimedAt: 0n,
        maxFinishedAt: 0, sumFinishedAt: 0n, queuedCount: 0, claimedCount: 0, startedCount: 0,
        finishedCount: 0, failedCount: 0, expiredCount: 0, machineCount: 0, detailLen: 0, sessionLen: 0, runnerSum: 0,
      }
      byTask.set(run.taskId, entry)
    }
    entry.total++
    if (!entry.minId || run.id < entry.minId) entry.minId = run.id
    if (!entry.maxId || run.id > entry.maxId) entry.maxId = run.id
    if (run.at > entry.maxAt) entry.maxAt = run.at
    entry.sumAt += BigInt(run.at)
    if (run.claimedAt !== null) {
      if (run.claimedAt > entry.maxClaimedAt) entry.maxClaimedAt = run.claimedAt
      entry.sumClaimedAt += BigInt(run.claimedAt)
    }
    if (run.finishedAt !== null) {
      if (run.finishedAt > entry.maxFinishedAt) entry.maxFinishedAt = run.finishedAt
      entry.sumFinishedAt += BigInt(run.finishedAt)
    }
    if (run.state === "queued") entry.queuedCount++
    else if (run.state === "claimed") entry.claimedCount++
    else if (run.state === "started") entry.startedCount++
    else if (run.state === "finished") entry.finishedCount++
    else if (run.state === "failed") entry.failedCount++
    if (run.outcome === "expired") entry.expiredCount++
    if (run.machineId !== null) entry.machineCount++
    entry.detailLen += utf8Bytes(run.detail)
    entry.sessionLen += utf8Bytes(run.sessionId)
    entry.runnerSum += runnerCode(run.runner)
  }
  return [...byTask.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([taskId, entry]) => ({
      taskId,
      total: entry.total,
      minId: entry.minId,
      maxId: entry.maxId,
      maxAt: entry.maxAt,
      sumAt: entry.sumAt.toString(),
      maxClaimedAt: entry.maxClaimedAt,
      sumClaimedAt: entry.sumClaimedAt.toString(),
      maxFinishedAt: entry.maxFinishedAt,
      sumFinishedAt: entry.sumFinishedAt.toString(),
      queuedCount: entry.queuedCount,
      claimedCount: entry.claimedCount,
      startedCount: entry.startedCount,
      finishedCount: entry.finishedCount,
      failedCount: entry.failedCount,
      expiredCount: entry.expiredCount,
      machineCount: entry.machineCount,
      detailLen: entry.detailLen,
      sessionLen: entry.sessionLen,
      runnerSum: entry.runnerSum,
    }))
}

function formatTasksEtag(
  workspaceId: string,
  rows: Awaited<ReturnType<typeof taskRowsQuery>>,
  summaries: readonly TaskRunSummary[],
) {
  const hash = createHash("sha256")
  hash.update(workspaceId)
  hash.update("\0")
  for (const t of rows) {
    hash.update("\x1e")
    hash.update(`${t.id}\x1f${t.name.length}:${t.name}\x1f${t.enabled ? 1 : 0}\x1f${t.prompt.length}:`)
    hash.update(t.prompt)
    hash.update(`\x1f${JSON.stringify(t.schedule)}\x1f${t.nextRunAt ?? ""}\x1f${t.provider}\x1f${t.model}\x1f${JSON.stringify(t.options)}\x1f${t.project.length}:${t.project}\x1f${t.worktreeBase ?? ""}\x1f${t.machineId ?? ""}\x1f${t.anyComputer ? 1 : 0}\x1f${t.createdAt}`)
  }
  hash.update("\0")
  for (const s of summaries) {
    hash.update(`\x1e${s.taskId}\x1f${s.total}\x1f${s.minId}\x1f${s.maxId}\x1f${s.maxAt}\x1f${s.sumAt}\x1f${s.maxClaimedAt}\x1f${s.sumClaimedAt}\x1f${s.maxFinishedAt}\x1f${s.sumFinishedAt}\x1f${s.queuedCount}\x1f${s.claimedCount}\x1f${s.startedCount}\x1f${s.finishedCount}\x1f${s.failedCount}\x1f${s.expiredCount}\x1f${s.machineCount}\x1f${s.detailLen}\x1f${s.sessionLen}\x1f${s.runnerSum}`)
  }
  return `W/"${hash.digest("hex")}"`
}

function buildTaskList(
  rows: Awaited<ReturnType<typeof taskRowsQuery>>,
  runs: Awaited<ReturnType<typeof taskRunsQuery>>,
) {
  const byTask = Map.groupBy(runs, run => run.taskId)
  return {
    tasks: rows.map(task => ({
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
    const [owned, rows, summaries] = await batchQueries(db, [
      () => ownWorkspaceQuery(db, userId, workspaceId),
      () => taskRowsQuery(db, workspaceId),
      () => taskRunSummaryQuery(db, workspaceId),
    ] as const)
    if (!owned[0]) throw notFound()
    const etag = formatTasksEtag(workspaceId, rows, summaries)
    if (etagMatches(ifNoneMatch, etag)) return { status: 304, etag }
    const [freshRows, freshRuns] = await batchQueries(db, [
      () => taskRowsQuery(db, workspaceId),
      () => taskRunsQuery(db, workspaceId),
    ] as const)
    const freshEtag = formatTasksEtag(workspaceId, freshRows, summarizeTaskRuns(freshRuns))
    return { status: 200, etag: freshEtag, body: buildTaskList(freshRows, freshRuns) }
  }
  const [owned, rows, runs] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => taskRowsQuery(db, workspaceId),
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
  const selectTask = () => db.select({ name: webhooks.name, schedule: webhooks.schedule, enabled: webhooks.enabled }).from(webhooks).where(ownedWhere)
  let owned: { id: string }[]
  let tasks: { name: string; schedule: typeof webhooks.$inferSelect.schedule; enabled: boolean }[]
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
  const active = enabled ?? task.enabled
  // A paused task has no next run. Resuming counts from now, so a paused week does not fire at once.
  const nextRunAt = !active ? null : schedule || !task.enabled ? nextRun(schedule ?? task.schedule!, now) : undefined
  const fields = Object.entries(input).filter(([key, value]) => key !== "id" && key !== "taskId" && value !== undefined).map(([key]) => key)
  const [saved] = await withHistory(db, () => db.update(webhooks).set({
    ...settings, schedule, enabled: active, nextRunAt,
    ...(machineId !== undefined && { machineId, anyComputer: machineId === null }),
  }).where(ownedWhere).returning(taskColumns), { workspaceId, type: "task.updated", data: { fields }, subject: `task:${taskId}`, label: settings.name ?? task.name, at: now }, by)
  if (!saved) throw missing()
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
