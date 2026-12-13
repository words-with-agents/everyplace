import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { updateMachine } from "../../../../utils/everyplace"
import { MachineBody, MachineParams } from "../../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: MachineBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id, machineId } = await getValidatedRouterParams(event, MachineParams)
    return updateMachine(db, user.id, id, machineId, await event.req.json())
  },
})
