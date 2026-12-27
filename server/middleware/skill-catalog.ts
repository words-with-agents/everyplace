import { defineHandler } from "h3"
import { db } from "vite-hub/database"

export default defineHandler(async event => {
  const { pathname } = event.url
  if (!pathname.startsWith("/.well-known/skills/") && !pathname.startsWith("/.well-known/agent-skills/")) return
  const { serveCatalog } = await import("../utils/skill-catalog")
  return serveCatalog(db, event.req)
})
