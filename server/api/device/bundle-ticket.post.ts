import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { issueBundleTicket, machineFromToken } from "../../utils/everyplace"
import { BundleTicket } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: BundleTicket },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    const target = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
    return issueBundleTicket(db, target, await event.req.json(), useServerEnv(event).auth.secret.unseal())
  },
})
