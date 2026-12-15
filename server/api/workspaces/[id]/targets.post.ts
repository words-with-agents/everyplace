import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { setTargetDefault } from "../../../utils/everyplace"
import { TargetDefault, WorkspaceParams } from "../../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: TargetDefault },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return setTargetDefault(db, user.id, id, await event.req.json())
  },
})
