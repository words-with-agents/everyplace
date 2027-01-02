import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { canUseTeleproxy } from "../../../utils/access"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { HISTORY_CACHE_CONTROL, HistoryQuery, workspaceHistoryResponse } from "../../../utils/history"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const filters = await getValidatedQuery(event, HistoryQuery)
  const operator = canUseTeleproxy(user.id, useServerEnv(event).everyplace.teleproxyUsers.unseal())
  const result = await workspaceHistoryResponse(
    db,
    user.id,
    id,
    filters,
    operator ? [] : ["teleproxy"],
    event.req.headers.get("if-none-match"),
  )
  if (result.status === 304) {
    return new Response(null, { status: 304, headers: { etag: result.etag, "cache-control": HISTORY_CACHE_CONTROL } })
  }
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", HISTORY_CACHE_CONTROL)
  return result.body
})
