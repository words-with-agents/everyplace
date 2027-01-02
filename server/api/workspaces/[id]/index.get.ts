import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { getWorkspaceWithInventory } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

/** Items and computers of one workspace the user owns. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const query = event.url.searchParams
  const filesMode = query.get("files") === "paths" ? "paths" : undefined
  const bodyMode = query.get("body") === "summary" ? "summary" : undefined
  return getWorkspaceWithInventory(db, user.id, id, query.get("since"), query.get("have"), query.get("blobs"), query.get("targets"), filesMode, bodyMode)
})
