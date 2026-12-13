import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { deviceSync, machineFromToken } from "../../utils/loadout"
import { SyncBody } from "../../utils/loadout-schemas"

/** `everyplace sync` polls here with its computer token: it reports its state and gets the items when they changed. */
export default defineValidatedHandler({
  validate: { body: SyncBody },
  async handler(event) {
    const machine = await machineFromToken(db, event.req.headers.get("authorization"))
    event.res.headers.set("cache-control", "no-store")
    return deviceSync(db, machine, await event.req.json())
  },
})
