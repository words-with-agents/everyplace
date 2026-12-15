import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../../utils/user"
import { setSkillTarget } from "../../../../../utils/everyplace"
import { MachineParams, MachineTarget } from "../../../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: MachineTarget },
  async handler(event) {
    const user = await requireUser(event)
    const { id, machineId } = await getValidatedRouterParams(event, MachineParams)
    return setSkillTarget(db, user.id, id, machineId, await event.req.json())
  },
})
