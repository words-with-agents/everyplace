import { useAuth } from "vite-hub/auth/server"
import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { teleproxyServer } from "../../utils/everyplace"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "no-store")
  return teleproxyServer(db, useAuth(event).api, event.req.headers.get("authorization"), useServerEnv(event).everyplace.teleproxyUsers.unseal())
})
