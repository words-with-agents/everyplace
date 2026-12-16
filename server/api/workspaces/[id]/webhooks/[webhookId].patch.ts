import { defineHandler, getValidatedRouterParams, readValidatedBody } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { setWebhookEnabled, WebhookEnabled, WebhookParams } from "../../../../utils/webhooks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const params = await getValidatedRouterParams(event, WebhookParams)
  const { enabled } = await readValidatedBody(event, v.pick(WebhookEnabled, ["enabled"]))
  return setWebhookEnabled(db, user.id, { ...params, enabled })
})
