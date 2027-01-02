import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireAuth } from "vite-hub/auth/server"
import { useServerEnv } from "vite-hub/env"
import { updateMachine } from "../../../../utils/everyplace"
import { requirePasskeyForComputer } from "../../../../utils/recent-passkey"
import { MachineBody, MachineParams } from "../../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: MachineBody },
  async handler(event) {
    const { user, session } = await requireAuth(event)
    const { id, machineId } = await getValidatedRouterParams(event, MachineParams)
    const edit = await event.req.json()
    if ("skillsOnly" in edit && !edit.skillsOnly) await requirePasskeyForComputer(db, useServerEnv(event).everyplace.services, user.id, session)
    return updateMachine(db, user.id, id, machineId, edit)
  },
})
