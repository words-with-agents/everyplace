import { and, eq, exists } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { ClaudeFallback } from "../../shared/teleproxy.ts"
import { everyplaceMachines as machines, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { canUseTeleproxy } from "./access.ts"
import { ownWorkspace, type Db } from "./everyplace.ts"
import { MachineParams } from "./everyplace-schemas.ts"

export const ClaudeFallbackBody = v.strictObject({
  machineId: MachineParams.entries.machineId,
  revision: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  rule: v.nullable(ClaudeFallback),
})

export async function claudeFallback(db: Db, userId: string, workspaceId: string, users: string, edit?: v.InferOutput<typeof ClaudeFallbackBody>) {
  const { primaryMachineId } = await ownWorkspace(db, userId, workspaceId)
  if (!canUseTeleproxy(userId, users)) throw new HTTPError({ status: 403, message: "Teleproxy is disabled." })
  const machineId = edit?.machineId ?? primaryMachineId
  if (!machineId) return { machineId: null, revision: 0, rule: null }
  const target = and(eq(machines.workspaceId, workspaceId), eq(machines.id, machineId), eq(machines.skillsOnly, false),
    exists(db.select({ id: spaces.id }).from(spaces).where(and(eq(spaces.id, workspaceId), eq(spaces.primaryMachineId, machineId)))))
  const fields = { machineId: machines.id, revision: machines.claudeFallbackRevision, rule: machines.claudeFallback }
  const [row] = edit
    ? await db.update(machines).set({ claudeFallback: edit.rule, claudeFallbackRevision: edit.revision + 1 })
        .where(and(target, eq(machines.claudeFallbackRevision, edit.revision))).returning(fields)
    : await db.select(fields).from(machines).where(target)
  if (!row) throw new HTTPError({ status: 409, message: "Check that the primary has a full pairing and reload the rule." })
  return row
}
