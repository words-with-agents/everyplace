import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { deviceSyncFromToken } from "../../utils/everyplace"
import { SyncBody } from "../../utils/everyplace-schemas"

/** `everyplace sync` polls here with its computer token: it reports its state and gets the items when they changed. */
export default defineValidatedHandler({
  validate: { body: SyncBody },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    const answer = await deviceSyncFromToken(db, event.req.headers.get("authorization"), await event.req.json())
    // Tells a full computer that its gateway can use online services.
    return useServerEnv(event).everyplace.services === "on" && !answer.skillsOnly ? { ...answer, services: true } : answer
  },
})
