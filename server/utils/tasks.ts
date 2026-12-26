import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { OWNER, withHistory, type Actor } from "./history.ts"
import { HTTPError } from "h3"
import * as v from "valibot"
import { nextRun, Schedule } from "../../shared/schedule.ts"
import { webhookDeliveries as deliveries, webhooks } from "../databases/default/everyplace.ts"
import { batchQueries, type Db, newId, ownWorkspace, ownWorkspaceQuery } from "./everyplace.ts"
import { sha256 } from "./tokens.ts"
import { WorkspaceParams } from "./everyplace-schemas.ts"
import { checkTarget, WebhookBody, WebhookParams } from "./webhooks.ts"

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

const missing = () => new HTTPError({ status: 404, message: "No task with that id." })
const tasksIn = (workspaceId: string) => and(eq(webhooks.workspaceId, workspaceId), isNotNull(webhooks.schedule))

async function ownTask(db: Db, userId: string, workspaceId: string, taskId: string) {
  await ownWorkspace(db, userId, workspaceId)
  return and(eq(webhooks.id, taskId), tasksIn(workspaceId))
}

export async function createTask(db: Db, userId: string, body: v.InferOutput<typeof TaskBody>, now = Date.now(), by: Actor = OWNER) {
  const { id: workspaceId, machineId, schedule, ...settings } = body
  await ownWorkspace(db, userId, workspaceId)
  if (machineId) await checkTarget(db, workspaceId, machineId)
  const id = newId("wh_")
  const tokenHash = await sha256(crypto.randomUUID())
  const [task] = await withHistory(db, () => db.insert(webhooks).values({
    ...settings, id, workspaceId, schedule, nextRunAt: nextRun(schedule, now), createdAt: now,
    worktreeBase: settings.worktreeBase ?? null, machineId: machineId ?? null, anyComputer: !machineId,
    // The column is unique and required. Nobody keeps this value, and the public URL refuses tasks anyway.
    tokenHash,
    // Webhook settings a task never reads. The age limit applies: a run nobody picks up in an hour expires.
    filters: [], maxPerHour: 20, maxAgeSeconds: 3600,
  }).returning(taskColumns), { workspaceId, type: "task.created", data: {}, subject: `task:${id}`, label: settings.name, machineId, at: now }, by)
  return task!
}

export async function listTasks(db: Db, userId: string, workspaceId: string) {
  const recent = alias(deliveries, "recent")
  const topRuns = db.select({ id: recent.id }).from(recent)
    .where(eq(recent.webhookId, webhooks.id))
    .orderBy(desc(recent.at))
    .limit(RUNS_LISTED)
  const [owned, rows, runs] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select(taskColumns).from(webhooks).where(tasksIn(workspaceId)).orderBy(asc(webhooks.createdAt)),
    () => db.select({
      id: deliveries.id, taskId: deliveries.webhookId, at: deliveries.at, replayKey: deliveries.replayKey,
      outcome: deliveries.outcome, state: deliveries.state, machineId: deliveries.machineId, runner: deliveries.runner,
      sessionId: deliveries.sessionId, detail: deliveries.detail, claimedAt: deliveries.claimedAt, finishedAt: deliveries.finishedAt,
    }).from(webhooks)
      .innerJoin(deliveries, inArray(deliveries.id, topRuns))
      .where(tasksIn(workspaceId)),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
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

export async function updateTask(db: Db, userId: string, input: v.InferOutput<typeof TaskUpdate>, now = Date.now(), by: Actor = OWNER) {
  const { id: workspaceId, taskId, machineId, schedule, enabled, ...settings } = input
  const owned = await ownTask(db, userId, workspaceId, taskId)
  const [task] = await db.select({ name: webhooks.name, schedule: webhooks.schedule, enabled: webhooks.enabled }).from(webhooks).where(owned)
  if (!task) throw missing()
  if (machineId) await checkTarget(db, workspaceId, machineId)
  const active = enabled ?? task.enabled
  // A paused task has no next run. Resuming counts from now, so a paused week does not fire at once.
  const nextRunAt = !active ? null : schedule || !task.enabled ? nextRun(schedule ?? task.schedule!, now) : undefined
  const fields = Object.keys(input).filter(key => key !== "id" && key !== "taskId" && input[key as keyof typeof input] !== undefined)
  const [saved] = await withHistory(db, () => db.update(webhooks).set({
    ...settings, schedule, enabled: active, nextRunAt,
    ...(machineId !== undefined && { machineId, anyComputer: machineId === null }),
  }).where(owned).returning(taskColumns), { workspaceId, type: "task.updated", data: { fields }, subject: `task:${taskId}`, label: settings.name ?? task.name, at: now }, by)
  if (!saved) throw missing()
  return saved
}

/** Queues one run now. The schedule and the next run stay as they are. */
export async function runTask(db: Db, userId: string, workspaceId: string, taskId: string, now = Date.now(), by: Actor = OWNER) {
  const [task] = await db.select({ name: webhooks.name, enabled: webhooks.enabled }).from(webhooks).where(await ownTask(db, userId, workspaceId, taskId))
  if (!task) throw missing()
  // Computers only claim runs of enabled tasks, so this run would wait and expire.
  if (!task.enabled) throw new HTTPError({ status: 409, message: "Resume the task to run it." })
  const id = newId("wd_")
  await withHistory(db, () => db.insert(deliveries).values({ id, webhookId: taskId, at: now, outcome: "accepted", state: "queued" }),
    { workspaceId, type: "task.run.requested", data: {}, subject: `task:${taskId}`, label: task.name, at: now }, by)
  return { id, at: now }
}

export async function deleteTask(db: Db, userId: string, workspaceId: string, taskId: string, by: Actor = OWNER) {
  const owned = await ownTask(db, userId, workspaceId, taskId)
  const [task] = await db.select({ name: webhooks.name }).from(webhooks).where(owned)
  const [removed] = await withHistory(db, () => db.delete(webhooks).where(owned).returning({ id: webhooks.id }),
    task ? { workspaceId, type: "task.deleted", data: {}, subject: `task:${taskId}`, label: task.name } : null, by)
  if (!removed) throw missing()
  return { id: removed.id, removed: true }
}
