import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { getWorkspaceLogoResponse } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

/** Serves a profile's custom PNG logo as binary bytes with immutable ETag caching. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return getWorkspaceLogoResponse(db, user.id, id, {
    version: event.url.searchParams.get("v"),
    ifNoneMatch: event.req.headers.get("if-none-match"),
  })
})
