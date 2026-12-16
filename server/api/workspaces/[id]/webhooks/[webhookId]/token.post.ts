import { defineHandler, getValidatedRouterParams } from "h3"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../../utils/user"
import { rotateWebhookToken, WebhookParams } from "../../../../../utils/webhooks"

/** The old URL stops working at once. The new one is shown here and never again. */
export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id, webhookId } = await getValidatedRouterParams(event, WebhookParams)
  event.res.headers.set("cache-control", "no-store")
  return rotateWebhookToken(db, user.id, id, webhookId)
})
