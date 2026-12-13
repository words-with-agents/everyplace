import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { ResetBody } from "../../../../shared/teleproxy"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { queueReset } from "../../../utils/teleproxy"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: ResetBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return queueReset(db, user.id, id, useServerEnv(event).everyplace.teleproxyUsers.unseal(), await event.req.json())
  },
})
