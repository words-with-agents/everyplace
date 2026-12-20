import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken } from "../../utils/everyplace"
import { claimDeliveries, DeviceHooksBody, reportDelivery } from "../../utils/webhooks"

/** A computer that opted in to webhooks claims waiting deliveries here and reports the sessions it started. */
export default defineValidatedHandler({
  validate: { body: DeviceHooksBody },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
    const body = await event.req.json()
    return body.action === "claim" ? claimDeliveries(db, machine, body.runners, Date.now(), body.limit) : reportDelivery(db, machine, body)
  },
})
