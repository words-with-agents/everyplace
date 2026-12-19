import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { setSkillProjects } from "../../../utils/everyplace"
import { SkillProjects, WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: SkillProjects },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return setSkillProjects(db, user.id, id, await event.req.json())
  },
})
