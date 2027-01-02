import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { FleetSearch, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { fleetLimitationsResponse, LIMITATIONS_CACHE_CONTROL } from "../../../utils/limitations"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const result = await fleetLimitationsResponse(
    db,
    user.id,
    id,
    await getValidatedQuery(event, FleetSearch),
    "console",
    event.req.headers.get("if-none-match"),
  )
  if (result.status === 304) {
    return new Response(null, { status: 304, headers: { etag: result.etag, "cache-control": LIMITATIONS_CACHE_CONTROL } })
  }
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", LIMITATIONS_CACHE_CONTROL)
  return result.body
})
