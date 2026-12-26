import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { issueBundleTicketFromToken } from "../../utils/device-inline"
import { BundleTicket } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: BundleTicket },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    return issueBundleTicketFromToken(db, event.req.headers.get("authorization"), await event.req.json(), useServerEnv(event).auth.secret.unseal())
  },
})
