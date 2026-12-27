import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { readTeleproxyWithReaderResponse, TELEPROXY_CACHE_CONTROL } from "../../../utils/teleproxy"
import { requireUser } from "../../../utils/user"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const result = await readTeleproxyWithReaderResponse(
    db,
    user.id,
    id,
    useServerEnv(event).everyplace.teleproxyUsers.unseal(),
    event.req.headers.get("if-none-match"),
  )
  event.res.headers.set("etag", result.etag)
  event.res.headers.set("cache-control", TELEPROXY_CACHE_CONTROL)
  if (result.status === 304) {
    event.res.status = 304
    return
  }
  return result.body
})
