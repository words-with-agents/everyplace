import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { workspaceActivity } from "../../../utils/computer-activity"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return workspaceActivity(db, user.id, id)
})
