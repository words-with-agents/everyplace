import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { workspaceActions } from "../../../utils/actions"
import { ActionLogSearch, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return workspaceActions(db, user.id, id, await getValidatedQuery(event, ActionLogSearch))
})
