import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { deleteItem } from "../../../../utils/loadout"
import { ItemParams } from "../../../../utils/loadout-schemas"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, itemId } = await getValidatedRouterParams(event, ItemParams)
  return deleteItem(db, user.id, id, itemId)
})
