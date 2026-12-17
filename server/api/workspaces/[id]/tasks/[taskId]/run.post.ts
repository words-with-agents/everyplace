import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../../utils/user"
import { runTask, TaskParams } from "../../../../../utils/tasks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, taskId } = await getValidatedRouterParams(event, TaskParams)
  return runTask(db, user.id, id, taskId)
})
