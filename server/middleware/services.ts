import { defineHandler, type H3Event } from "h3"
import { useServerEnv } from "vite-hub/env"

async function handleServices(event: H3Event, keys: string) {
  const [{ db }, { requireAuth }, { serveServices }] = await Promise.all([
    import("vite-hub/database"),
    import("vite-hub/auth/server"),
    import("../utils/services.ts"),
  ])
  return serveServices(event, db, (await requireAuth(event)).session, keys)
}

async function handleDevice(event: H3Event, env: ReturnType<typeof useServerEnv>) {
  const [{ db }, { serveDeviceServices }] = await Promise.all([
    import("vite-hub/database"),
    import("../utils/device-services.ts"),
  ])
  return serveDeviceServices(event, db, env)
}

// A middleware and not files under `server/api`: while the switch is off nothing answers here, so these addresses
// get exactly what any address that Everyplace does not know gets.
export default defineHandler(event => {
  const { pathname } = event.url
  const device = pathname === "/api/device/services" && event.req.method === "POST"
  if (!device && pathname !== "/api/services" && !pathname.startsWith("/api/services/")) return
  // Only the exact word turns it on, so a missing or mistyped value keeps it off.
  const env = useServerEnv(event), { services, servicesKeys } = env.everyplace
  if (services !== "on") return
  if (device) return handleDevice(event, env)
  return handleServices(event, servicesKeys.unseal())
})
