import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import * as v from "valibot"
import { requireUser } from "../../../utils/user"
import { setAgentAccess } from "../../../utils/agent-library"
import { WorkspaceParams } from "../../../utils/loadout-schemas"

export default defineValidatedHandler({
  validate: { body: v.object({ access: v.picklist(["off", "read", "publish"]) }) },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { access } = await event.req.json()
    return setAgentAccess(db, user.id, id, access)
  },
})
