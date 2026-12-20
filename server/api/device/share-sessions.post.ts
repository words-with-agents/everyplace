import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { deviceShareSessions } from "../../utils/everyplace"
import { DeviceShareSessionsBody } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: DeviceShareSessionsBody },
  async handler(event) {
    const { enabled } = await event.req.json()
    return deviceShareSessions(db, useAuth(event).api, event.req.headers.get("authorization"), enabled)
  },
})
