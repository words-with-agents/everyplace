import { defineHandler, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"

async function handleServices(event: H3Event) {
  const [{ requireAuth }, { serveServices }, { openVault }] = await Promise.all([
    import("vite-hub/auth/server"),
    import("../utils/services.ts"),
    import("../utils/open-vault.ts"),
  ])
  const { session } = await requireAuth(event)
  return serveServices(event, openVault(event, { session: session.token }))
}

async function handleDevice(event: H3Event) {
  const [{ serveDeviceServices }, { openVault }] = await Promise.all([
    import("../utils/device-services.ts"),
    import("../utils/open-vault.ts"),
  ])
  return serveDeviceServices(event, openVault(event, { computer: event.req.headers.get("authorization") ?? "" }))
}

// A middleware and not files under `server/api`: while the switch is off nothing answers here, so these addresses
// get exactly what any address that Everyplace does not know gets.
export default defineHandler(event => {
  const { pathname } = event.url
  const device = pathname === "/api/device/services" && event.req.method === "POST"
  if (!device && pathname !== "/api/services" && !pathname.startsWith("/api/services/")) return
  // Only the exact word turns it on, so a missing or mistyped value keeps it off.
  if (useServerEnv(event).everyplace.services !== "on") return
  return device ? handleDevice(event) : handleServices(event)
})
