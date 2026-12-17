import { and, eq, exists, lt, lte, or, sql, type SQLWrapper } from "drizzle-orm"
import { nextRun } from "../../shared/schedule.ts"
import { everyplaceMachines, webhookDeliveries as deliveries, webhooks } from "../databases/default/everyplace.ts"
import { batchQueries, type DeviceMachine, type Db, newId } from "./everyplace.ts"
import { KEEP_DELIVERIES_MS } from "./webhooks.ts"

// Apart from `tasks.ts` because the sync poll imports it: nothing here reads another module while loading, so the
// import cycle through `everyplace.ts` stays harmless.

const dueFor = (workspaceId: string | SQLWrapper, machineId: string | SQLWrapper, now: number) => and(
  eq(webhooks.workspaceId, workspaceId), eq(webhooks.enabled, true), lte(webhooks.nextRunAt, now),
  or(eq(webhooks.machineId, machineId), eq(webhooks.anyComputer, true)),
)

/** Part of the sync poll's first read, so a poll with nothing due costs no extra query. */
export function hasDueTasks(db: Db, now: number) {
  return sql<boolean>`${exists(db.select({ id: webhooks.id }).from(webhooks).where(dueFor(everyplaceMachines.workspaceId, everyplaceMachines.id, now)))}`.mapWith(Boolean)
}

/**
 * Queues one run for each due task this computer could take: the run first, keyed by its slot, then the next slot,
 * only if nobody moved it. A crash between the two repeats an insert that the replay key turns into a no-op, and two
 * computers polling at once queue one run. After a long gap a task runs once, for its oldest slot, and its next
 * run is the first slot after now.
 */
export async function startDueTasks(db: Db, machine: Pick<DeviceMachine, "id" | "workspaceId">, now: number) {
  const due = await db.select({ id: webhooks.id, schedule: webhooks.schedule, nextRunAt: webhooks.nextRunAt }).from(webhooks)
    .where(dueFor(machine.workspaceId, machine.id, now))
  for (const { id, schedule, nextRunAt } of due) {
    await batchQueries(db, [
      () => db.delete(deliveries).where(and(eq(deliveries.webhookId, id), lt(deliveries.at, now - KEEP_DELIVERIES_MS))),
      () => db.insert(deliveries).values({ id: newId("wd_"), webhookId: id, at: now, outcome: "accepted", state: "queued", replayKey: `schedule:${nextRunAt}` })
        .onConflictDoNothing(),
      () => db.update(webhooks).set({ nextRunAt: nextRun(schedule!, now) }).where(and(eq(webhooks.id, id), eq(webhooks.nextRunAt, nextRunAt!))),
    ] as const)
  }
}
