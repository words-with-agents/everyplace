import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { setPrimary } from "../../../utils/loadout"
import { PrimaryBody, WorkspaceParams } from "../../../utils/loadout-schemas"

export default defineValidatedHandler({
  validate: { body: PrimaryBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { machineId, previous } = await event.req.json()
    return setPrimary(db, user.id, id, machineId, previous)
  },
})
