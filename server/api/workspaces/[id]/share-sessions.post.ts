import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { ownWorkspace, setShareSessions } from "../../../utils/everyplace"
import { ShareSessionsBody, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: ShareSessionsBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    await ownWorkspace(db, user.id, id)
    const { enabled } = await event.req.json()
    return setShareSessions(db, user.id, enabled)
  },
})
