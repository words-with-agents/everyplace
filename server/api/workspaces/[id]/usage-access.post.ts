import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { UsageAccessBody, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"
import { setAgentUsageAccess } from "../../../utils/usage"

export default defineValidatedHandler({
  validate: { body: UsageAccessBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { enabled } = await event.req.json()
    return setAgentUsageAccess(db, user.id, id, enabled)
  },
})
