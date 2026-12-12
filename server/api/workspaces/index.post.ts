import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../utils/user"
import { createWorkspace } from "../../utils/loadout"
import { WorkspaceBody } from "../../utils/loadout-schemas"

export default defineValidatedHandler({
  validate: { body: WorkspaceBody },
  async handler(event) {
    const user = await requireUser(event)
    const { name } = await event.req.json()
    return createWorkspace(db, user.id, name)
  },
})
