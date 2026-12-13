import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { isMember } from "../../../utils/access"
import { teleproxySummary } from "../../../utils/teleproxy-reader"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "no-store")
  const env = useServerEnv(event)
  return teleproxySummary(db, event.req.headers.get("authorization"), env.everyplace.teleproxyUsers.unseal(), person => isMember(person, env))
})
