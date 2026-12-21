export const mcpSteps = ["Account URL required", "HTTP response", "OAuth discovery", "tools/list", "tools/call resolve-library-id", "tools/call search_docs_chunks"] as const

interface McpCheck {
  step?: typeof mcpSteps[number]
  source?: "Claude" | "MCP Registry" | "Provider docs"
}

export interface Plugin {
  id: string
  name: string
  description: string
  mcp?: string
  mcpCheck?: McpCheck
  storeId?: string
  chatgpt?: string
  claude?: string
  claudePlugin?: string
  desktop?: boolean
  registry?: string
  repository?: string
}

// Store listings are reviewed separately. A catalog ID need not be a store slug.
export const plugins: readonly Plugin[] = [
  { id: "notion", name: "Notion", description: "Find and update pages and databases", mcp: "https://mcp.notion.com/mcp", chatgpt: "notion", claude: "notion-connector" },
  { id: "gmail", name: "Gmail", description: "Search email and draft replies", claude: "gmail" },
  { id: "google-calendar", name: "Google Calendar", description: "Check availability and schedule meetings", claude: "google-calendar" },
  { id: "google-drive", name: "Google Drive", description: "Find files and read documents", claude: "google-drive" },
  { id: "slack", name: "Slack", description: "Find conversations and share updates", claude: "slack-connector" },
  { id: "granola", name: "Granola", description: "Find meeting notes and follow-ups", claude: "granola" },
  { id: "wispr-flow", name: "Wispr Flow", description: "Search meeting transcripts", mcp: "https://api.wisprflow.ai/connect/mcp" },
  { id: "linear", name: "Linear", description: "Track issues and projects", mcp: "https://mcp.linear.app/mcp", claude: "linear-connector" },
  { id: "figma", name: "Figma", description: "Inspect designs and components", mcp: "https://mcp.figma.com/mcp", claude: "figma-connector" },
  { id: "canva", name: "Canva", description: "Create and edit designs", claude: "canva-connector" },
  { id: "airtable", name: "Airtable", description: "Find and update records", mcp: "https://mcp.airtable.com/mcp", claude: "airtable-connector" },
  { id: "github", name: "GitHub", description: "Review code and manage issues", mcp: "https://api.githubcopilot.com/mcp/" },
  { id: "stripe", name: "Stripe", description: "Look up payments and customers", mcp: "https://mcp.stripe.com", claude: "stripe-connector" },
  { id: "posthog", name: "PostHog", description: "Explore product usage", mcp: "https://mcp.posthog.com/mcp" },
  { id: "sentry", name: "Sentry", description: "Investigate errors and traces", mcp: "https://mcp.sentry.dev/mcp", claude: "sentry-connector" },
  { id: "supabase", name: "Supabase", description: "Query databases and manage projects", mcp: "https://mcp.supabase.com/mcp", claude: "supabase-connector" },
  { id: "vercel", name: "Vercel", description: "Check deployments and logs", mcp: "https://mcp.vercel.com", claude: "vercel-connector" },
  { id: "netlify", name: "Netlify", description: "Manage sites and deploys", mcp: "https://mcp.netlify.com/mcp" },
  { id: "cloudflare", name: "Cloudflare", description: "Manage Workers and infrastructure", mcp: "https://mcp.cloudflare.com/mcp" },
  { id: "productlane", name: "Productlane", description: "Review customer feedback", mcp: "https://productlane.com/api/mcp" },
  { id: "mobbin", name: "Mobbin", description: "Find interface design examples", mcp: "https://api.mobbin.com/mcp" },
]

export const chatUrls = { Claude: "https://claude.ai/new", ChatGPT: "https://chatgpt.com/" }

export function claudeConnector(name: string, url: string) {
  const params = new URLSearchParams({ modal: "add-custom-connector", connectorName: name, connectorUrl: url })
  return "https://claude.ai/customize/connectors?" + params
}

const byId = new Map(plugins.map(plugin => [plugin.id, plugin]))

export function getPlugin(id: string) {
  return byId.get(id)
}

export const openaiPluginId = /^(?:plugin_(?:asdk_app|templated_apps|connector(?:_1p)?)|Plugin|plugins)_[a-f0-9]{32}$/
export const githubRepository = /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/
export const registryName = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-zA-Z0-9_-]+$/

interface Listing {
  id: string
  rank?: number
  name?: string
  description: string
}

export interface CatalogUpdate {
  version: 1
  listings: (Listing & { slug: string; kind?: "desktop" | "plugin"; tier?: "partner" | "anthropic" })[]
  openai?: (Listing & { pluginId: string })[]
  checks?: (McpCheck & {
    id: string
    registry?: string
    github?: { repo: string; stars: number; pushedAt: string }
  })[]
  unavailable: string[]
  notionInstall: boolean
}

// Only use a store label in a setup prompt when it spells the public ID.
// Descriptions, instructions and URLs from the feed never enter a chat.
function promptName({ id, name, storeId = id }: Plugin) {
  return getPlugin(id)?.name ?? (name.toLowerCase().replace(/[ .-]/g, "") === storeId.replaceAll("-", "") ? name : storeId)
}

export function publicCatalog(apps: readonly { id: string; name: string }[], update?: CatalogUpdate | null): readonly Plugin[] {
  if (!update) return plugins
  const connectors = new Map<string, CatalogUpdate["listings"][number]>()
  const extensions = new Map<string, CatalogUpdate["listings"][number]>()
  const openai = new Map<string, NonNullable<CatalogUpdate["openai"]>[number]>()
  const names = new Map(apps.map(app => [app.id, app.name]))
  function bookmark({ id, name }: Listing, fallback: string, destinations: ReadonlyMap<string, unknown>) {
    const normalize = (label: string) => label.toLowerCase().replace(/[ .-]/g, "")
    const canonical = normalize(getPlugin(id)?.name ?? id)
    const label = name ? normalize(name) : canonical
    // Reserve bare IDs for canonical names even when no competing listing exists yet.
    // Store slugs cannot contain colons, so the label can safely follow the slug.
    const key = label === canonical ? id : "product:" + id + ":" + label
    return destinations.has(key) ? fallback + ":" + label : key
  }

  // Prefer the reviewed connector, then the bare slug, independent of feed order.
  const priority = ({ id, slug }: CatalogUpdate["listings"][number]) =>
    slug === getPlugin(id)?.claude ? 0 : slug === id ? 1 : 2
  for (const item of [...update.listings].sort((a, b) => priority(a) - priority(b))) {
    const { id, slug, kind } = item
    if (!/^[a-z0-9-]+$/.test(id)) continue
    if (kind === "plugin" && slug === id) extensions.set(bookmark(item, "plugin:" + slug, extensions), item)
    else if (kind !== "plugin" && (slug === id || slug === id + "-connector")) {
      const identity = !item.tier && !kind && !getPlugin(id) && names.has(id) ? { ...item, name: names.get(id) } : item
      connectors.set(bookmark(identity, "connector:" + slug, connectors), item)
    }
  }
  for (const item of update.openai ?? []) {
    if (/^[a-z0-9-]+$/.test(item.id) && openaiPluginId.test(item.pluginId)) {
      openai.set(bookmark(item, "openai:" + item.id, openai), item)
    }
  }
  const checks = new Map(update.checks?.map(item => [(item.source ?? "") + ":" + item.id, item]))
  const catalog = [...plugins]
  for (const id of new Set([...connectors.keys(), ...extensions.keys(), ...openai.keys()])) {
    const item = connectors.get(id) ?? openai.get(id) ?? extensions.get(id)
    if (!item || getPlugin(id)) continue
    // Older connector feeds omitted verification metadata and used local names.
    const connector = connectors.get(id)
    const legacy = connector && !connector.tier && !connector.kind
    const name = legacy
      ? names.get(item.id) ?? (item.name?.toLowerCase() === item.id ? item.name : undefined)
      : item.name ?? names.get(item.id)
    if (name) catalog.push({ id, name, description: item.description, storeId: item.id })
  }
  // Only the first page of OpenAI has a known position. Sitemap order is arbitrary.
  const rank = (id: string) => Math.min(connectors.get(id)?.rank ?? Infinity, extensions.get(id)?.rank ?? Infinity, openai.get(id)?.rank ?? Infinity)
  catalog.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, "en"))
  return catalog.map(plugin => {
    const { id } = plugin
    const connector = connectors.get(id)
    const app = openai.get(id)
    const check = checks.get(":" + id)
      ?? (connector && checks.get("Claude:" + connector.slug))
      ?? (app && (checks.get("MCP Registry:" + app.id) ?? checks.get("Provider docs:" + app.id)))
    return {
      ...plugin,
      claude: connector?.slug,
      desktop: connector?.kind === "desktop",
      claudePlugin: extensions.get(id)?.slug,
      mcpCheck: check,
      mcp: update.unavailable.includes(id) ? undefined : plugin.mcp,
      chatgpt: app?.pluginId ?? (update.notionInstall ? plugin.chatgpt : undefined),
      registry: check?.registry,
      repository: check?.github?.repo,
    }
  })
}

// Only public catalog data may go into a chat URL, even when IDs come from local storage.
export function pluginSetup(ids: readonly string[], catalog = plugins) {
  const selected = catalog.filter(plugin => ids.includes(plugin.id))
  if (!selected.length) return
  const single = selected.length === 1 ? selected[0] : undefined
  const names = selected.map(promptName).join(", ")
  const prompt = `Help me set up ${names} in this account. Guide me through the official integrations I still need. Ask before making changes.`
  const query = new URLSearchParams({ q: prompt })
  const chatgpt = single?.chatgpt
    ? `https://chatgpt.com/plugins/${single.chatgpt}?` + new URLSearchParams({ install: "", prompt })
    : chatUrls.ChatGPT + "?" + query
  const sources: Record<string, string> = {}
  if (single?.claude) sources[single.desktop ? "Claude Desktop" : "Claude"] = "https://claude.com/marketplace/plugins/" + single.claude
  if (single?.claudePlugin) sources["Claude plugin"] = "https://claude.com/marketplace/plugins/" + single.claudePlugin
  if (single?.chatgpt && openaiPluginId.test(single.chatgpt)) sources.OpenAI = "https://openai.com/business/plugins/" + (single.storeId ?? single.id) + "/"
  if (single?.registry && registryName.test(single.registry)) {
    sources["MCP Registry"] = "https://registry.modelcontextprotocol.io/v0.1/servers/" + encodeURIComponent(single.registry) + "/versions/latest"
  }
  if (single?.repository && githubRepository.test(single.repository)) sources.GitHub = "https://github.com/" + single.repository
  const official = single?.claude || single?.claudePlugin || sources.OpenAI
  const trust: "high" | "medium" | "basic" = official ? "high" : sources["MCP Registry"] ? "medium" : "basic"
  return {
    single,
    trust: single ? trust : undefined,
    sources,
    prompt,
    links: { ChatGPT: chatgpt, Claude: chatUrls.Claude + "?" + query },
  }
}
