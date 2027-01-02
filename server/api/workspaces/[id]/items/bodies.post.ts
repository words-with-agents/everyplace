import { defineHandler, getValidatedRouterParams, readValidatedBody } from "h3"
import { db } from "vite-hub/database"
import { ItemBodiesInput, WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { getImportItemBodies } from "../../../../utils/items-batch"
import { requireUser } from "../../../../utils/user"

/** Read just the skill and instruction bodies needed to review an import. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const { ids } = await readValidatedBody(event, ItemBodiesInput)
  return getImportItemBodies(db, user.id, id, ids)
})
