import { defineHandler, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"

async function handleServices(event: H3Event) {
  const [{ requireAuth }, { serveServices }, { openVault }, { isListedUser }] = await Promise.all([
    import("vite-hub/auth/server"),
    import("../utils/services.ts"),
    import("../utils/open-vault.ts"),
    import("../utils/access.ts"),
  ])
  const { session } = await requireAuth(event)
  return serveServices(event, openVault(event, { session: session.token }), isListedUser(session.userId, useServerEnv(event).everyplace.productAdmins.unseal()))
}

// A middleware and not files under `server/api`: while the switch is off nothing answers here, so these addresses
// get exactly what any address that Everyplace does not know gets.
export default defineHandler(event => {
  const { pathname } = event.url
  if (pathname !== "/api/services" && !pathname.startsWith("/api/services/")) return
  // Only the exact word turns it on, so a missing or mistyped value keeps it off.
  if (useServerEnv(event).everyplace.services !== "on") return
  return handleServices(event)
})
