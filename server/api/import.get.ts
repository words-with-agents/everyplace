import { requireRateLimit } from "vite-hub/rate-limit"
import { defineHandler, getQuery } from "h3"
import { previewSkills } from "../utils/preview"
import { requireUser } from "../utils/user"

export default defineHandler(async (event) => {
  await requireUser(event)
  await requireRateLimit(event, "import-skills", { limit: 20, window: "1m" })
  return previewSkills(getQuery(event).source)
})
