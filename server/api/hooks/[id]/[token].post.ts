import { defineHandler, getRouterParams } from "h3"
import { db } from "vite-hub/database"
import { receiveWebhook } from "../../../utils/webhooks"

/** Anyone holding the URL can post here. The token in it is the only credential, and only its hash is stored. */
export default defineHandler(async (event) => {
  const { id, outcome, status } = await receiveWebhook(db, getRouterParams(event), event.req)
  event.res.status = status
  event.res.headers.set("cache-control", "no-store")
  if (status === 429) event.res.headers.set("retry-after", "60")
  return { id, outcome }
})
