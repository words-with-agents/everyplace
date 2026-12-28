import { defineHandler, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"

async function handleServices(event: H3Event, keys: string) {
  const [{ db }, { requireUser }, { serveServices }] = await Promise.all([
    import("vite-hub/database"),
    import("../utils/user.ts"),
    import("../utils/services.ts"),
  ])
  return serveServices(event, db, (await requireUser(event)).id, keys)
}

// A middleware and not files under `server/api`: while the switch is off nothing answers here, so these addresses
// get exactly what any address that Everyplace does not know gets.
export default defineHandler(event => {
  const { pathname } = event.url
  if (pathname !== "/api/services" && !pathname.startsWith("/api/services/")) return
  // Only the exact word turns it on, so a missing or mistyped value keeps it off.
  const { services, servicesKeys } = useServerEnv(event).everyplace
  if (services !== "on") return
  return handleServices(event, servicesKeys.unseal())
})
