import { defineHandler } from "h3"

async function handleCatalog(req: Request) {
  const [{ db }, { serveCatalog }] = await Promise.all([
    import("vite-hub/database"),
    import("../utils/skill-catalog"),
  ])
  return serveCatalog(db, req)
}

export default defineHandler(event => {
  const { pathname } = event.url
  if (!pathname.startsWith("/.well-known/skills/") && !pathname.startsWith("/.well-known/agent-skills/")) return
  return handleCatalog(event.req)
})
