import { defineHandler } from "h3"
import { serveMcpOAuthDiscovery } from "vite-hub/auth/mcp"

export default defineHandler(event => {
  if (!event.url.pathname.startsWith("/.well-known/")) return
  return serveMcpOAuthDiscovery(event.req, {
    resourceName: "Everyplace",
    resourceDocumentation: `${event.url.origin}/docs#connect-an-agent`,
  })
})
