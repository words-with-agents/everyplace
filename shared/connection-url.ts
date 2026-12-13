export const SUPERX_MCP = "https://api.superx.so/v1/mcp"
export const LANDINGFOLIO_MCP = "https://mcp.landingfolio.com/mcp"

export function isLandingfolioMcp(address: string | URL) {
  try {
    return new URL(address).href === LANDINGFOLIO_MCP
  } catch {
    return false
  }
}

export function connectionUrlError(url: URL) {
  if (url.username || url.password) return "Remove credentials before sharing this address."
  if (url.protocol !== "https:") return "Use an https:// address"
  if (url.hostname.replace(/\.$/, "") === "mcp.landingfolio.com" && !isLandingfolioMcp(url)) {
    return "Use the public Landingfolio address and set the dashboard token in your agent."
  }
  // SuperX also offers a keyed URL for clients that cannot send headers. Never sync that URL.
  if (url.hostname.replace(/\.$/, "") === "api.superx.so" && url.href !== SUPERX_MCP) {
    return "Use the public SuperX address and set the API key in your agent."
  }
  return ""
}
