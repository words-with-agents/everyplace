import { useLogger } from "evlog/nitro/v3"
import { defineHandler, getValidatedQuery, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { UsageRouteQuery, WorkspaceParams } from "../../../utils/everyplace-schemas"
import { USAGE_CACHE_CONTROL, workspaceUsageResponse } from "../../../utils/usage"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const query = await getValidatedQuery(event, UsageRouteQuery)
  const result = await workspaceUsageResponse(
    db,
    user.id,
    id,
    {
      days: query.days ? Number(query.days) as 7 | 30 | 90 : undefined,
      format: query.format,
      summary: query.summary,
      machineId: query.machineId,
      kind: query.kind,
      names: query.name === undefined ? undefined : Array.isArray(query.name) ? query.name : [query.name],
    },
    event.req.headers.get("if-none-match"),
  )
  useLogger(event).set({ usageRows: result.logRows })
  if (result.status === 304) {
    return new Response(null, { status: 304, headers: { etag: result.etag, "cache-control": USAGE_CACHE_CONTROL } })
  }
  if ("rawJson" in result) {
    return new Response(result.rawJson, {
      status: 200,
      headers: { "content-type": "application/json", etag: result.etag, "cache-control": USAGE_CACHE_CONTROL },
    })
  }
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", USAGE_CACHE_CONTROL)
  return result.body
})
