import { and, eq, exists } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { ClaudeFallbackState, DeviceFallbackEdit } from "../../shared/teleproxy.ts"
import { everyplaceMachines as machines, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { ownWorkspace, teleproxyPrimary, type Db } from "./everyplace.ts"
import { OWNER, withHistory, type Actor } from "./history.ts"
import type { MachineKeys } from "./machine-keys.ts"

export const ClaudeFallbackBody = v.strictObject({
  ...ClaudeFallbackState.entries,
  allowDeviceEdits: v.optional(v.boolean()),
})
export const DeviceFallbackBody = v.union([v.strictObject({}), DeviceFallbackEdit])

export async function deviceClaudeFallback(db: Db, keys: MachineKeys, auth: string | null, users: string, input: v.InferOutput<typeof DeviceFallbackBody>) {
  const primary = await teleproxyPrimary(db, keys, auth, users)
  const edit = "confirm" in input ? input : undefined
  if (primary.skillsOnly || (edit && (edit.machineId !== primary.machineId || !primary.allowDeviceEdits)))
    throw new HTTPError({ status: 403, message: "Check the primary pairing and device edit permission." })
  const { machineId, revision, rule } = await primaryRule(db, primary.workspaceId, primary.machineId, edit, true, `machine:${primary.machineId}`)
  return { machineId, revision, rule }
}

export async function claudeFallback(db: Db, userId: string, workspaceId: string, users: string, edit?: v.InferOutput<typeof ClaudeFallbackBody>, by: Actor = OWNER) {
  const { primaryMachineId } = await ownWorkspace(db, userId, workspaceId)
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  const machineId = edit?.machineId ?? primaryMachineId
  if (!machineId) return { machineId: null, revision: 0, rule: null, allowDeviceEdits: false }
  return primaryRule(db, workspaceId, machineId, edit, false, by)
}

async function primaryRule(db: Db, workspaceId: string, machineId: string, edit: v.InferOutput<typeof ClaudeFallbackBody> | undefined, device: boolean, by: Actor) {
  const target = and(eq(machines.workspaceId, workspaceId), eq(machines.id, machineId), eq(machines.skillsOnly, false),
    exists(db.select({ id: spaces.id }).from(spaces).where(and(eq(spaces.id, workspaceId), eq(spaces.primaryMachineId, machineId)))))
  const fields = { machineId: machines.id, revision: machines.claudeFallbackRevision, rule: machines.claudeFallback, allowDeviceEdits: machines.claudeFallbackDeviceEdits }
  const [row] = edit
    ? await withHistory(db, () => db.update(machines).set({
        claudeFallback: edit.rule, claudeFallbackRevision: edit.revision + 1,
        claudeFallbackDeviceEdits: device ? undefined : edit.allowDeviceEdits,
      })
        .where(and(target, eq(machines.claudeFallbackRevision, edit.revision), device ? eq(machines.claudeFallbackDeviceEdits, true) : undefined)).returning(fields),
      { workspaceId, type: "teleproxy.fallback.changed", data: { revision: edit.revision + 1, rules: Array.isArray(edit.rule) ? edit.rule.length : edit.rule ? 1 : 0 }, machineId }, by)
    : await db.select(fields).from(machines).where(target)
  if (!row) throw new HTTPError({ status: 409, message: "Check that the primary has a full pairing and reload the rule." })
  return row
}
