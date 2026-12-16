import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { deleteWebhook, WebhookParams } from "../../../../utils/webhooks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, webhookId } = await getValidatedRouterParams(event, WebhookParams)
  return deleteWebhook(db, user.id, id, webhookId)
})
