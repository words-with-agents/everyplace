import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { setDiscovery } from "../../../../utils/everyplace"
import { DiscoveryBody, MachineParams } from "../../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: DiscoveryBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id, machineId } = await getValidatedRouterParams(event, MachineParams)
    const { enabled } = await event.req.json()
    return setDiscovery(db, user.id, id, machineId, enabled)
  },
})
