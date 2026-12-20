import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { DeviceFallbackBody, deviceClaudeFallback } from "../../utils/claude-fallback"

export default defineValidatedHandler({
  validate: { body: DeviceFallbackBody },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    return deviceClaudeFallback(db, useAuth(event).api, event.req.headers.get("authorization"), useServerEnv(event).everyplace.teleproxyUsers.unseal(), await event.req.json())
  },
})
