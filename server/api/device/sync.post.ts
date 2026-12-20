import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { deviceSyncFromToken } from "../../utils/everyplace"
import { SyncBody } from "../../utils/everyplace-schemas"

/** `everyplace sync` polls here with its computer token: it reports its state and gets the items when they changed. */
export default defineValidatedHandler({
  validate: { body: SyncBody },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    return deviceSyncFromToken(db, useAuth(event).api, event.req.headers.get("authorization"), await event.req.json())
  },
})
