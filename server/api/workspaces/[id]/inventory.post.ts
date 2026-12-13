import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { InventoryBody } from "../../../../shared/connection-inventory"
import { saveInventory } from "../../../utils/connection-inventory"
import { WorkspaceParams } from "../../../utils/everyplace-schemas"
import { requireUser } from "../../../utils/user"

export default defineValidatedHandler({
  validate: { body: InventoryBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    return saveInventory(db, user.id, id, await event.req.json())
  },
})
