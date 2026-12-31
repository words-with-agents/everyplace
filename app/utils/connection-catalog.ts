import { getPlugin, plugins } from "@everyplace/ai-plugins"
import whitePlates from "./logo-plates.json" with { type: "json" }
import { isLandingfolioMcp, LANDINGFOLIO_MCP, SUPERX_MCP } from "../../shared/connection-url.ts"

export type CatalogApp = { id: string; name: string; category: string; icon?: number; url?: string; customUrl?: boolean }
export interface SnapshotCatalogApp {
  id: string
  name: string
  category: string
  icon: number
}
export type CompactCatalogTuple = [id: string, name: string, category: number] | [id: string, name: string, category: number, icon: number]
export type CompactCatalogEntry = readonly [string, string, number] | readonly [string, string, number, number] | readonly (string | number)[]
export interface CompactCatalogSnapshot {
  readonly c: readonly string[]
  readonly a: readonly CompactCatalogEntry[]
}
export type CatalogSnapshot = readonly CatalogApp[] | CompactCatalogSnapshot

export function encodeCatalogSnapshot(entries: readonly CatalogApp[]): { c: string[]; a: CompactCatalogTuple[] } {
  const categories: string[] = []
  const categoryIndex = new Map<string, number>()
  const apps: CompactCatalogTuple[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    let catIdx = categoryIndex.get(entry.category)
    if (catIdx === undefined) {
      catIdx = categories.length
      categoryIndex.set(entry.category, catIdx)
      categories.push(entry.category)
    }
    const icon = entry.icon ?? i
    if (icon === i) apps.push([entry.id, entry.name, catIdx])
    else apps.push([entry.id, entry.name, catIdx, icon])
  }
  return { c: categories, a: apps }
}

export function decodeCatalogSnapshot(snapshot: CompactCatalogSnapshot): SnapshotCatalogApp[]
export function decodeCatalogSnapshot(snapshot: CatalogSnapshot | null | undefined): CatalogApp[]
export function decodeCatalogSnapshot(snapshot: CatalogSnapshot | null | undefined): CatalogApp[] {
  if (!snapshot) return []
  if (Array.isArray(snapshot)) return snapshot.slice()
  if (!("c" in snapshot) || !("a" in snapshot)) return []
  const { c, a } = snapshot
  if (!Array.isArray(c) || !Array.isArray(a)) return []
  const out: SnapshotCatalogApp[] = []
  for (let i = 0; i < a.length; i++) {
    const row = a[i]
    if (!Array.isArray(row) || row.length < 3) continue
    const id = row[0]
    const name = row[1]
    const catIdx = row[2]
    const explicitIcon = row[3]
    if (typeof id !== "string" || typeof name !== "string" || typeof catIdx !== "number") continue
    const category = c[catIdx] ?? "Other"
    const icon = typeof explicitIcon === "number" ? explicitIcon : i
    out.push({ id, name, category, icon })
  }
  return out
}

export const logosPerSide = 12
export const logosPerSheet = logosPerSide ** 2
export const logoSpriteVersion = "558a1725"

const needsWhitePlate = new Set(whitePlates)

export function logoStyle(icon: number) {
  const x = icon % logosPerSide
  const y = Math.floor(icon / logosPerSide) % logosPerSide
  const sheet = Math.floor(icon / logosPerSheet)
  return {
    "--logo-light": `url(/executor-logos-${sheet}.webp?v=${logoSpriteVersion})`,
    "--logo-dark": `url(/executor-logos-dark-${sheet}.webp?v=${logoSpriteVersion})`,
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
export function connectionCatalog(snapshot: CatalogSnapshot): CatalogApp[] {
  return [
    { id: "landingfolio", name: "Landingfolio", category: "Design", url: LANDINGFOLIO_MCP },
    { id: "drop", name: "Drop", category: "Productivity", url: "https://drop.vitehub.dev/mcp" },
    { id: "superx", name: "SuperX", category: "Social media", url: SUPERX_MCP },
    { id: "openseo", name: "OpenSEO", category: "Marketing", url: "https://app.openseo.so/mcp" },
    { id: "vitehub", name: "ViteHub Console", category: "Developer tools", url: "https://console.vitehub.dev/mcp/account" },
    ...decodeCatalogSnapshot(snapshot).map(app => ({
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

interface PreparedCatalogApp {
  app: CatalogApp
  name: string
  category: string
  haystack: string
}

const preparedCatalogCache = new WeakMap<readonly CatalogApp[], PreparedCatalogApp[]>()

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
