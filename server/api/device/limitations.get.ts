import { defineHandler, getValidatedQuery } from "h3"
import { db } from "vite-hub/database"
import { FleetSearch } from "../../utils/everyplace-schemas"
import { deviceLimitationsResponse, LIMITATIONS_CACHE_CONTROL } from "../../utils/limitations"

export default defineHandler(async (event) => {
  const result = await deviceLimitationsResponse(
    db,
    event.req.headers.get("authorization"),
    await getValidatedQuery(event, FleetSearch),
    event.req.headers.get("if-none-match"),
  )
  if (result.status === 304) {
    return new Response(null, { status: 304, headers: { etag: result.etag, "cache-control": LIMITATIONS_CACHE_CONTROL } })
  }
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", LIMITATIONS_CACHE_CONTROL)
  return result.body
})
