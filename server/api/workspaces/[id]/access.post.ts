import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { setAgentAccess } from "../../../utils/agent-library"
import { AccessBody, WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: AccessBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { access } = await event.req.json()
    return setAgentAccess(db, user.id, id, access)
  },
})
