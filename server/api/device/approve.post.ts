import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { requireAuth, useAuth } from "vite-hub/auth/server"
import { useServerEnv } from "vite-hub/env"
import { bindDevice, ownWorkspace } from "../../utils/everyplace"
import { DeviceApproveBody } from "../../utils/everyplace-schemas"
import { requirePasskeyForComputer } from "../../utils/recent-passkey"

/** A person approves the computer showing `userCode` and chooses the workspace it joins. */
export default defineValidatedHandler({
  validate: { body: DeviceApproveBody },
  async handler(event) {
    const { user, session } = await requireAuth(event)
    const { userCode, workspaceId, skillsOnly } = await event.req.json()
    await ownWorkspace(db, user.id, workspaceId)
    if (!skillsOnly) await requirePasskeyForComputer(db, useServerEnv(event).everyplace.services, user.id, session)
    // Only the session that opened the code can approve it, so a stranger's guess never replaces its workspace.
    await useAuth(event).api.deviceApprove({ body: { userCode }, headers: event.req.headers })
    await bindDevice(db, user.id, workspaceId, userCode, skillsOnly, true)
    return { ok: true as const }
  },
})
