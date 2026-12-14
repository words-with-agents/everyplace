import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { workspaceJobs } from "../../../utils/jobs"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return workspaceJobs(db, user.id, id)
})
