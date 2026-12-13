import { useLogger } from "evlog/nitro/v3"
import { defineValidatedHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { saveItem } from "../../../../utils/everyplace"
import { ItemBody, WorkspaceParams } from "../../../../utils/everyplace-schemas"

/** Creates an item without `id`; updates with `id` and the `version` that was edited, 409 if it moved on. */
export default defineValidatedHandler({
  validate: { body: ItemBody },
  async handler(event) {
    const user = await requireUser(event)
    const { id } = await getValidatedRouterParams(event, WorkspaceParams)
    const input = await event.req.json()
    useLogger(event).set({ kind: input.kind })
    return saveItem(db, user.id, id, input)
  },
})
