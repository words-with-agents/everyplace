import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { releaseResponse, requestedRelease } from "../../../../../utils/skill-access"

export default defineHandler(async event => {
  const release = await requestedRelease(db, event)
  return releaseResponse(event, release.digest, release)
})
