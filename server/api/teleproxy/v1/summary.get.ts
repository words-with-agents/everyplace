import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { isMember } from "../../../utils/access"
import { teleproxySummaryResponse } from "../../../utils/teleproxy-reader"

export default defineHandler((event) => {
  const env = useServerEnv(event)
  return teleproxySummaryResponse(db, event.req, env.everyplace.teleproxyUsers.unseal(), person => isMember(person, env))
})
