import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { reportTailscaleFromToken } from "../../utils/device-inline"
import { TailscaleBody } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: TailscaleBody },
  async handler(event) {
    return reportTailscaleFromToken(db, event.req.headers.get("authorization"), await event.req.json())
  },
})
