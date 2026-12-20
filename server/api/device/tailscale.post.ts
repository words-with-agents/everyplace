import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { machineFromToken, reportTailscale } from "../../utils/everyplace"
import { TailscaleBody } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: TailscaleBody },
  async handler(event) {
    const machine = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
    return reportTailscale(db, machine.id, await event.req.json())
  },
})
