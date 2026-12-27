import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { updateWorkspace } from "../../../utils/everyplace"
import { WorkspaceParams, WorkspaceSettings } from "../../../utils/everyplace-schemas"

const WorkspaceSettingsPatch = v.object({
  name: WorkspaceSettings.entries.name,
  logo: v.optional(WorkspaceSettings.entries.logo),
})

export default defineValidatedHandler({
  validate: { body: WorkspaceSettingsPatch },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const { name, logo } = await event.req.json()
    return updateWorkspace(db, user.id, id, logo === undefined ? { name } : { name, logo })
  },
})
