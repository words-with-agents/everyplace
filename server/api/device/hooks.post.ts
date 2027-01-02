import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { claimDeliveriesFromToken, DeviceHooksBody, reportDeliveryFromToken } from "../../utils/webhooks"

/** A computer that opted in to webhooks claims waiting deliveries here and reports the sessions it started. */
export default defineValidatedHandler({
  validate: { body: DeviceHooksBody },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    const authorization = event.req.headers.get("authorization")
    const body = await event.req.json()
    return body.action === "claim"
      ? claimDeliveriesFromToken(db, authorization, body.runners, Date.now(), body.limit)
      : reportDeliveryFromToken(db, authorization, body)
  },
})
