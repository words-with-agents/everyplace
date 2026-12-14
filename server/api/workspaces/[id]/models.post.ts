import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { saveModelRule } from "../../../utils/everyplace"
import { ModelEdit, WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: ModelEdit },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return saveModelRule(db, user.id, id, await event.req.json())
  },
})
