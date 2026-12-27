import { getPlugin, plugins } from "@everyplace/ai-plugins"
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
// A public MCP address alone does not make an Executor import safe to map automatically.
const importable = new Set([
  "airtable", "cloudflare", "posthog", "netlify", "productlane", "mobbin", "github",
  "linear", "notion", "sentry", "figma", "stripe", "vercel", "supabase",
])
export const directServers = new Map<string, string>()
for (const { id, mcp } of plugins) {
  if (mcp && importable.has(id)) directServers.set(id, mcp)
}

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
      url: getPlugin(app.id)?.mcp,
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

interface CachedCatalogIndex {
  apps: readonly CatalogApp[]
  byId: Map<string, CatalogApp>
  byHost: Map<string, CatalogApp>
  byName: Map<string, CatalogApp>
}

interface PreparedCatalogApp {
  app: CatalogApp
  name: string
  category: string
  haystack: string
}

const preparedCatalogCache = new WeakMap<readonly CatalogApp[], PreparedCatalogApp[]>()
const catalogIndexCache = new WeakMap<readonly CatalogApp[], CachedCatalogIndex>()

function catalogHost(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function getCatalogIndex(catalog: readonly CatalogApp[]): CachedCatalogIndex {
  const cached = catalogIndexCache.get(catalog)
  if (cached) return cached
  const byId = new Map<string, CatalogApp>()
  const byHost = new Map<string, CatalogApp>()
  const byName = new Map<string, CatalogApp>()
  for (let i = 0; i < catalog.length; i++) {
    const app = catalog[i]!
    if (!byId.has(app.id)) byId.set(app.id, app)
    if (app.url) {
      const host = catalogHost(app.url)
      if (!byHost.has(host)) byHost.set(host, app)
    }
    if (!byName.has(app.name)) byName.set(app.name, app)
  }
  const index: CachedCatalogIndex = { apps: catalog, byId, byHost, byName }
  catalogIndexCache.set(catalog, index)
  return index
}

function preparedCatalog(apps: readonly CatalogApp[]): PreparedCatalogApp[] {
  const cached = preparedCatalogCache.get(apps)
  if (cached && cached.length === apps.length) return cached
  const prepared = apps.map(app => {
    const name = app.name.toLowerCase()
    const category = app.category.toLowerCase()
    return { app, name, category, haystack: `${name}\0${app.id}\0${category}` }
  })
  preparedCatalogCache.set(apps, prepared)
  return prepared
}

export function searchCatalog(apps: readonly CatalogApp[], query: string, category: string) {
  const term = query.trim().toLowerCase()
  const isDirect = category === "Direct MCP"
  const isAll = category === "All categories"
  if (!term) {
    if (isAll) return apps.slice()
    const out: CatalogApp[] = []
    for (let i = 0; i < apps.length; i++) {
      const app = apps[i]!
      if (isDirect ? app.url : app.category === category) out.push(app)
    }
    return out
  }
  const prepared = preparedCatalog(apps)
  const useHaystack = !term.includes("\0")
  const out: CatalogApp[] = []
  for (let i = 0; i < prepared.length; i++) {
    const entry = prepared[i]!
    const { app } = entry
    if (isDirect) {
      if (!app.url) continue
    } else if (!isAll && category !== app.category) continue
    const hit = useHaystack
      ? entry.haystack.includes(term)
      : entry.name.includes(term) || app.id.includes(term) || entry.category.includes(term)
    if (hit) out.push(app)
  }
  return out
}
