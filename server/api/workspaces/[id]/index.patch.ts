import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { updateWorkspace } from "../../../utils/everyplace"
import { WorkspaceParams, WorkspaceSettings } from "../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: WorkspaceSettings },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { name, logo } = await event.req.json()
    return updateWorkspace(db, user.id, id, { name, logo })
  },
})
