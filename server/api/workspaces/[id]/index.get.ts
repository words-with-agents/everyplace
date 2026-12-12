import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { getWorkspace } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

/** Items and computers of one workspace the user owns. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return getWorkspace(db, user.id, id)
})
