import { defineHandler } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { releaseResponse, requestedRelease } from "../../../../../utils/skill-access"

export default defineHandler(async event => {
  const release = await requestedRelease(db, useAuth(event).api, event, event.req.headers.get("if-none-match"))
  return releaseResponse(event, release.digest, release)
})
