import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { listTasksResponse, TASKS_CACHE_CONTROL } from "../../../../utils/tasks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const result = await listTasksResponse(db, user.id, id, event.req.headers.get("if-none-match"))
  if (result.status === 304) {
    return new Response(null, { status: 304, headers: { etag: result.etag, "cache-control": TASKS_CACHE_CONTROL } })
  }
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", TASKS_CACHE_CONTROL)
  return result.body
})
