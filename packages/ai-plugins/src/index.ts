export interface Plugin {
  id: string
  name: string
  description: string
  mcp?: string
  chatgpt?: string
  claude?: string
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

// Some store connectors can be checked without offering them for automatic import.
export const verificationServers = new Map([
  ...plugins.flatMap(plugin => plugin.mcp ? [[plugin.id, plugin.mcp] as const] : []),
  ["gmail", "https://gmailmcp.googleapis.com/mcp/v1"],
  ["slack", "https://mcp.slack.com/mcp"],
])

export const chatUrls = { Claude: "https://claude.ai/new", ChatGPT: "https://chatgpt.com/" }

export function claudeConnector(name: string, url: string) {
  const params = new URLSearchParams({ modal: "add-custom-connector", connectorName: name, connectorUrl: url })
  return "https://claude.ai/customize/connectors?" + params
}

const byId = new Map(plugins.map(plugin => [plugin.id, plugin]))

export function getPlugin(id: string) {
  return byId.get(id)
}

export interface CatalogUpdate {
  version: 1
  listings: { id: string; slug: string; name?: string; description: string }[]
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
  const catalog: Plugin[] = plugins.map(plugin => ({
    ...plugin,
    claude: listings.get(plugin.id)?.slug,
    mcp: update.unavailable.includes(plugin.id) ? undefined : plugin.mcp,
    chatgpt: plugin.id === "notion" && !update.notionInstall ? undefined : plugin.chatgpt,
  }))
  const names = new Map(apps.map(app => [app.id, app.name]))
  for (const { id, slug, name, description } of listings.values()) {
    const title = names.get(id) ?? brandName(id, name)
    if (title && !getPlugin(id)) catalog.push({ id, name: title, description, claude: slug })
  }
  return catalog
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
  return {
    single,
    prompt,
    links: { ChatGPT: chatgpt, Claude: chatUrls.Claude + "?" + query },
    claudeDirectory: single?.claude ? "https://claude.com/marketplace/plugins/" + single.claude : undefined,
  }
}
