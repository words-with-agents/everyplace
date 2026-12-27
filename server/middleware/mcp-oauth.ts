import { defineHandler } from "h3"

async function handleDiscovery(req: Request, origin: string) {
  const { serveMcpOAuthDiscovery } = await import("vite-hub/auth/mcp")
  return serveMcpOAuthDiscovery(req, {
    resourceName: "Everyplace",
    resourceDocumentation: `${origin}/docs#connect-an-agent`,
  })
}

export default defineHandler(event => {
  if (!event.url.pathname.startsWith("/.well-known/")) return
  return handleDiscovery(event.req, event.url.origin)
})
