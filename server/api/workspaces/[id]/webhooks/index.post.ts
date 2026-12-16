import { defineHandler, getValidatedRouterParams, readValidatedBody } from "h3"
import * as v from "valibot"
import { db } from "vite-hub/database"
import { requireUser } from "../../../../utils/user"
import { WorkspaceParams } from "../../../../utils/everyplace-schemas"
import { createWebhook, WebhookBody } from "../../../../utils/webhooks"

export default defineHandler(async (event) => {
  const user = await requireUser(event)
  const { id } = await getValidatedRouterParams(event, WorkspaceParams)
  const body = await readValidatedBody(event, v.omit(WebhookBody, ["id"]))
  event.res.headers.set("cache-control", "no-store")
  return createWebhook(db, user.id, { ...body, id })
})
