import { defineHandler, getValidatedRouterParams, readValidatedBody } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { createTask, TaskBody } from "../../../../utils/tasks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const body = await readValidatedBody(event, v.omit(TaskBody, ["id"]))
  return createTask(db, user.id, { ...body, id })
})
