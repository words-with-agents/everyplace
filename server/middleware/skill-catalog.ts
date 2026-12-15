import { defineHandler } from "h3"
import { db } from "vite-hub/database"
import { serveCatalog } from "../utils/skill-catalog"

export default defineHandler(event => {
  const { pathname } = event.url
  if (!pathname.startsWith("/.well-known/skills/") && !pathname.startsWith("/.well-known/agent-skills/")) return
  return serveCatalog(db, event.req)
})
