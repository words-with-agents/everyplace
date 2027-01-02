import { and, eq, exists } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { ClaudeFallbackState, DeviceFallbackEdit } from "../../shared/teleproxy.ts"
import { everyplaceMachines as machines, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { ownWorkspace, ownWorkspaceQuery, teleproxyPrimary, withBatchGate, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"

export const ClaudeFallbackBody = v.strictObject({
  ...ClaudeFallbackState.entries,
  allowDeviceEdits: v.optional(v.boolean()),
})
export const DeviceFallbackBody = v.union([v.strictObject({}), DeviceFallbackEdit])

export async function deviceClaudeFallback(db: Db, auth: string | null, users: string, input: v.InferOutput<typeof DeviceFallbackBody>) {
  const primary = await teleproxyPrimary(db, auth, users)
  const edit = "confirm" in input ? input : undefined
  if (primary.skillsOnly || (edit && (edit.machineId !== primary.machineId || !primary.allowDeviceEdits)))
    throw new HTTPError({ status: 403, message: "Check the primary pairing and device edit permission." })
  if (!edit) return { machineId: primary.machineId, revision: primary.claudeFallbackRevision, rule: primary.claudeFallback }
  const { machineId, revision, rule } = await primaryRule(db, primary.workspaceId, primary.machineId, edit, true, `machine:${primary.machineId}`)
  return { machineId, revision, rule }
}

export async function claudeFallback(db: Db, userId: string, workspaceId: string, users: string, edit?: v.InferOutput<typeof ClaudeFallbackBody>, by: Actor = OWNER) {
  if (!edit) {
    const [row] = await db.select({
      primaryMachineId: spaces.primaryMachineId,
      machineId: machines.id,
      revision: machines.claudeFallbackRevision,
      rule: machines.claudeFallback,
      allowDeviceEdits: machines.claudeFallbackDeviceEdits,
    }).from(spaces)
      .leftJoin(machines, and(
        eq(machines.id, spaces.primaryMachineId),
        eq(machines.workspaceId, spaces.id),
        eq(machines.skillsOnly, false),
      ))
      .where(and(eq(spaces.id, workspaceId), eq(spaces.userId, userId)))
    if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
    if (!row.primaryMachineId) return { machineId: null, revision: 0, rule: null, allowDeviceEdits: false }
    if (!row.machineId) throw new HTTPError({ status: 409, message: "Check that the primary has a full pairing and reload the rule." })
    return { machineId: row.machineId, revision: row.revision ?? 0, rule: row.rule, allowDeviceEdits: row.allowDeviceEdits ?? false }
  }
  if (!canUseTeleproxy(userId, users)) {
    await ownWorkspace(db, userId, workspaceId)
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  }
  if (edit.machineId) {
    const { allowed, result: row } = await withBatchGate(
      db,
      () => ownWorkspaceQuery(db, userId, workspaceId),
      d => updatePrimaryRule(d, workspaceId, edit.machineId, edit, false, by, userId),
    )
    if (!allowed) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (!row) throw new HTTPError({ status: 409, message: "Check that the primary has a full pairing and reload the rule." })
    return row
  }
  const { primaryMachineId } = await ownWorkspace(db, userId, workspaceId)
  if (!primaryMachineId) return { machineId: null, revision: 0, rule: null, allowDeviceEdits: false }
  return primaryRule(db, workspaceId, primaryMachineId, edit, false, by)
}

async function updatePrimaryRule(
  db: Db,
  workspaceId: string,
  machineId: string,
  edit: v.InferOutput<typeof ClaudeFallbackBody>,
  device: boolean,
  by: Actor,
  userId?: string,
) {
  const target = and(
    eq(machines.workspaceId, workspaceId),
    eq(machines.id, machineId),
    eq(machines.skillsOnly, false),
    exists(db.select({ id: spaces.id }).from(spaces).where(and(
      eq(spaces.id, workspaceId),
      userId ? eq(spaces.userId, userId) : undefined,
      eq(spaces.primaryMachineId, machineId),
    ))),
  )
  const fields = { machineId: machines.id, revision: machines.claudeFallbackRevision, rule: machines.claudeFallback, allowDeviceEdits: machines.claudeFallbackDeviceEdits }
  const [row] = await withHistory(db, () => db.update(machines).set({
    claudeFallback: edit.rule, claudeFallbackRevision: edit.revision + 1,
    claudeFallbackDeviceEdits: device ? undefined : edit.allowDeviceEdits,
  })
    .where(and(target, eq(machines.claudeFallbackRevision, edit.revision), device ? eq(machines.claudeFallbackDeviceEdits, true) : undefined)).returning(fields),
  { workspaceId, type: "teleproxy.fallback.changed", data: { revision: edit.revision + 1, rules: Array.isArray(edit.rule) ? edit.rule.length : edit.rule ? 1 : 0 }, machineId }, by)
  return row
}

async function primaryRule(db: Db, workspaceId: string, machineId: string, edit: v.InferOutput<typeof ClaudeFallbackBody>, device: boolean, by: Actor) {
  const row = await updatePrimaryRule(db, workspaceId, machineId, edit, device, by)
  if (!row) throw new HTTPError({ status: 409, message: "Check that the primary has a full pairing and reload the rule." })
  return row
}
