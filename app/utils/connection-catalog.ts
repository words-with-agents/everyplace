export type CatalogApp = { id: string; name: string; category: string; icon: number }

export const logosPerSide = 12
export const logosPerSheet = logosPerSide ** 2

export function logoStyle(icon: number) {
  const x = icon % logosPerSide
  const y = Math.floor(icon / logosPerSide) % logosPerSide
  return {
    backgroundImage: `url(/executor-logos-${Math.floor(icon / logosPerSheet)}.webp)`,
    backgroundSize: `${logosPerSide}em`,
    backgroundPosition: `-${x}em -${y}em`,
  }
}

// A catalog ID alone doesn't imply a standalone MCP server.
export const directServers = new Map([
  ["github", "https://api.githubcopilot.com/mcp/"],
  ["linear", "https://mcp.linear.app/mcp"],
  ["notion", "https://mcp.notion.com/mcp"],
  ["sentry", "https://mcp.sentry.dev/mcp"],
  ["figma", "https://mcp.figma.com/mcp"],
  ["stripe", "https://mcp.stripe.com"],
  ["vercel", "https://mcp.vercel.com"],
  ["supabase", "https://mcp.supabase.com/mcp"],
])

export function searchCatalog(apps: CatalogApp[], query: string, category: string) {
  const term = query.trim().toLowerCase()
  return apps.filter(app => {
    if (category === "Direct MCP") {
      if (!directServers.has(app.id)) return false
    } else if (category !== "All categories" && category !== app.category) return false
    return app.name.toLowerCase().includes(term) || app.id.includes(term) || app.category.toLowerCase().includes(term)
  })
}
