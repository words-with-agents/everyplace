import { defineHandler, getValidatedRouterParams, readValidatedBody } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { TaskParams, TaskUpdate, updateTask } from "../../../../utils/tasks"

/** Changes any of the task's settings, and pauses or resumes it with `enabled`. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const params = await getValidatedRouterParams(event, TaskParams)
  const body = await readValidatedBody(event, v.omit(TaskUpdate, ["id", "taskId"]))
  return updateTask(db, user.id, { ...body, ...params })
})
