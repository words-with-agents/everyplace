import whitePlates from "./logo-plates.json" with { type: "json" }
import { isLandingfolioMcp, LANDINGFOLIO_MCP, SUPERX_MCP } from "../../shared/connection-url.ts"

export type CatalogApp = { id: string; name: string; category: string; icon?: number; url?: string; customUrl?: boolean }

export const logosPerSide = 12
export const logosPerSheet = logosPerSide ** 2

const needsWhitePlate = new Set(whitePlates)

export function logoStyle(icon: number) {
  const x = icon % logosPerSide
  const y = Math.floor(icon / logosPerSide) % logosPerSide
  const sheet = Math.floor(icon / logosPerSheet)
  return {
    "--logo-light": `url(/executor-logos-${sheet}.webp)`,
    "--logo-dark": `url(/executor-logos-dark-${sheet}.webp)`,
    "--logo-plate": needsWhitePlate.has(icon) ? "#fff" : "transparent",
    backgroundSize: `${logosPerSide}em`,
    backgroundPosition: `-${x}em -${y}em`,
  }
}

// Import callers must verify the app is official. A slug match alone does not verify its owner.
export const directServers = new Map([
  ["airtable", "https://mcp.airtable.com/mcp"],
  ["cloudflare", "https://mcp.cloudflare.com/mcp"],
  ["posthog", "https://mcp.posthog.com/mcp"],
  ["netlify", "https://mcp.netlify.com/mcp"],
  ["productlane", "https://productlane.com/api/mcp"],
  ["mobbin", "https://api.mobbin.com/mcp"],
  ["github", "https://api.githubcopilot.com/mcp/"],
  ["linear", "https://mcp.linear.app/mcp"],
  ["notion", "https://mcp.notion.com/mcp"],
  ["sentry", "https://mcp.sentry.dev/mcp"],
  ["figma", "https://mcp.figma.com/mcp"],
  ["stripe", "https://mcp.stripe.com"],
  ["vercel", "https://mcp.vercel.com"],
  ["supabase", "https://mcp.supabase.com/mcp"],
])

// Custom Executor apps can use these same names for private installations. Keep them manual.
export function connectionCatalog(snapshot: CatalogApp[]): CatalogApp[] {
  return [
    { id: "landingfolio", name: "Landingfolio", category: "Design", url: LANDINGFOLIO_MCP },
    { id: "drop", name: "Drop", category: "Productivity", url: "https://drop.vitehub.dev/mcp" },
    { id: "superx", name: "SuperX", category: "Social media", url: SUPERX_MCP },
    { id: "openseo", name: "OpenSEO", category: "Marketing", url: "https://app.openseo.so/mcp" },
    { id: "vitehub", name: "ViteHub Console", category: "Developer tools", url: "https://console.vitehub.dev/mcp/account" },
    ...snapshot.map(app => ({
      ...app,
      url: app.id === "wispr-flow" ? "https://api.wisprflow.ai/connect/mcp" : directServers.get(app.id),
    })),
  ]
}

export function connectionConfig(items: { name: string; body: string }[]) {
  return JSON.stringify({
    mcpServers: Object.fromEntries(items.map(({ name, body }) => [name, {
      type: "http",
      url: body,
      ...(isLandingfolioMcp(body) ? { headers: { Authorization: "Bearer YOUR_LANDINGFOLIO_TOKEN" } } : {}),
    }])),
  }, null, 2)
}

export function searchCatalog(apps: CatalogApp[], query: string, category: string) {
  const term = query.trim().toLowerCase()
  return apps.filter(app => {
    if (category === "Direct MCP") {
      if (!app.url) return false
    } else if (category !== "All categories" && category !== app.category) return false
    return app.name.toLowerCase().includes(term) || app.id.includes(term) || app.category.toLowerCase().includes(term)
  })
}
