import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { ClaudeFallbackBody, claudeFallback } from "../../../utils/claude-fallback"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: ClaudeFallbackBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return claudeFallback(db, user.id, id, useServerEnv(event).everyplace.teleproxyUsers.unseal(), await event.req.json())
  },
})
