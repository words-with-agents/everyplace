import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../utils/user"
import { getWorkspaceWithInventory } from "../../../utils/everyplace"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"

/** Items and computers of one workspace the user owns. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const since = event.url.searchParams.get("since")
  return getWorkspaceWithInventory(db, user.id, id, since)
})
