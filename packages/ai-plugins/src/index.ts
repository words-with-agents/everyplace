export interface Plugin {
  id: string
  name: string
  description: string
  mcp?: string
  chatgpt?: string
  claude?: string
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

export const openaiPluginId = /^(?:plugin_(?:asdk_app|connector(?:_1p)?)|Plugin|plugins)_[a-f0-9]{32}$/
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
  listings: (Listing & { slug: string; tier?: "partner" | "anthropic" })[]
  openai?: (Listing & { pluginId: string })[]
  checks?: {
    id: string
    step?: "OAuth discovery" | "tools/list" | "tools/call resolve-library-id" | "tools/call search_docs_chunks"
    registry?: string
    github?: { repo: string; stars: number; pushedAt: string }
  }[]
  unavailable: string[]
  notionInstall: boolean
}

// A new brand absent from our snapshot may only contribute its own ID with
// capitalization. Never take instructions, endpoints or chat URLs from the feed.
export function brandName(id: string, name?: string) {
  return name && /^[A-Za-z][A-Za-z0-9]{1,39}$/.test(name) && name.toLowerCase() === id ? name : undefined
}

export function publicCatalog(apps: readonly { id: string; name: string }[], update?: CatalogUpdate | null): readonly Plugin[] {
  if (!update) return plugins
  const listings = new Map(update.listings.filter(({ id, slug }) =>
    /^[a-z0-9-]+$/.test(id) && (slug === id || slug === id + "-connector")).map(item => [item.id, item]))
  const openai = new Map(update.openai?.filter(({ id, pluginId }) =>
    /^[a-z0-9-]+$/.test(id) && openaiPluginId.test(pluginId)).map(item => [item.id, item]))
  const checks = new Map(update.checks?.map(item => [item.id, item]))
  const names = new Map(apps.map(app => [app.id, app.name]))
  const catalog = [...plugins]
  for (const id of new Set([...listings.keys(), ...openai.keys()])) {
    const item = listings.get(id) ?? openai.get(id)
    if (!item || getPlugin(id)) continue
    const name = names.get(id) ?? brandName(id, item.name)
    if (name) catalog.push({ id, name, description: item.description })
  }
  // Only the first page of OpenAI has a known position. Sitemap order is arbitrary.
  const rank = (id: string) => Math.min(listings.get(id)?.rank ?? Infinity, openai.get(id)?.rank ?? Infinity)
  catalog.sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, "en"))
  return catalog.map(plugin => {
    const { id } = plugin
    const check = checks.get(id)
    return {
      ...plugin,
      claude: listings.get(id)?.slug,
      mcp: update.unavailable.includes(id) ? undefined : plugin.mcp,
      chatgpt: openai.get(id)?.pluginId ?? (update.notionInstall ? plugin.chatgpt : undefined),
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
  const names = selected.map(plugin => plugin.name).join(", ")
  const prompt = `Help me set up ${names} in this account. Guide me through the official integrations I still need. Ask before making changes.`
  const query = new URLSearchParams({ q: prompt })
  const chatgpt = single?.chatgpt
    ? `https://chatgpt.com/plugins/${single.chatgpt}?` + new URLSearchParams({ install: "", prompt })
    : chatUrls.ChatGPT + "?" + query
  const sources: Record<string, string> = {}
  if (single?.claude) sources.Claude = "https://claude.com/marketplace/plugins/" + single.claude
  if (single?.chatgpt && openaiPluginId.test(single.chatgpt)) sources.OpenAI = "https://openai.com/business/plugins/" + single.id + "/"
  if (single?.registry && registryName.test(single.registry)) {
    sources["MCP Registry"] = "https://registry.modelcontextprotocol.io/v0.1/servers/" + encodeURIComponent(single.registry) + "/versions/latest"
  }
  if (single?.repository && githubRepository.test(single.repository)) sources.GitHub = "https://github.com/" + single.repository
  // A repository linked from the registry is not an independent identity check.
  const directories = [sources.Claude, sources.OpenAI, sources["MCP Registry"]].filter(Boolean).length
  const trust: "corroborated" | "listed" | "catalog" = directories > 1 ? "corroborated" : directories === 1 ? "listed" : "catalog"
  return {
    single,
    trust: single ? trust : undefined,
    sources,
    prompt,
    links: { ChatGPT: chatgpt, Claude: chatUrls.Claude + "?" + query },
  }
}
