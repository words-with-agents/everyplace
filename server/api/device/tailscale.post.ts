import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken, reportTailscale } from "../../utils/loadout"
import { TailscaleBody } from "../../utils/loadout-schemas"

export default defineValidatedHandler({
  validate: { body: TailscaleBody },
  async handler(event) {
    const machine = await machineFromToken(db, event.req.headers.get("authorization"))
    return reportTailscale(db, machine.id, await event.req.json())
  },
})
