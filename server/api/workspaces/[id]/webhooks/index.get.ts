import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { listWebhooksResponse, WEBHOOKS_CACHE_CONTROL } from "../../../../utils/webhooks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const result = await listWebhooksResponse(db, user.id, id, event.req.headers.get("if-none-match"))
  if (result.status === 304) {
    return new Response(null, { status: 304, headers: { etag: result.etag, "cache-control": WEBHOOKS_CACHE_CONTROL } })
  }
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", WEBHOOKS_CACHE_CONTROL)
  return result.body
})
