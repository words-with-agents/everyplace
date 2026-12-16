import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { listWebhooks } from "../../../../utils/webhooks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  return listWebhooks(db, user.id, id)
})
