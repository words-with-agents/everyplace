import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { teleproxyServer } from "../../utils/loadout"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "no-store")
  return teleproxyServer(db, event.req.headers.get("authorization"), useServerEnv(event).loadout.teleproxyUsers.unseal())
})
