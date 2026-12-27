import { defineHandler, getValidatedRouterParams, HTTPError } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { getItem } from "../../../../utils/everyplace"
import { ItemParams } from "../../../../utils/everyplace-schemas"

/** Full item record (including skill supporting files) for an item in a workspace the user owns. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, itemId } = await getValidatedRouterParams(event, ItemParams)
  const item = await getItem(db, user.id, id, itemId)
  if (!item) throw new HTTPError({ status: 404, message: "No item with that id." })
  return item
})
