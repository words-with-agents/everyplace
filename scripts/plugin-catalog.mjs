import { discoverMcpAuthorization, fetchMcpSession, McpFetchError } from "is-mcp-ok"
import { parse } from "valibot"
import { catalogFeed } from "../shared/plugin-catalog.ts"
import { brandName, getPlugin, plugins, pluginSetup } from "../packages/ai-plugins/src/index.ts"

export const marketplace = "https://claude.com/marketplace/plugins"

// These marketplace servers are pinned for verification only. They are never
// imported into a user's workspace or fetched from a URL supplied by the feed.
export const servers = new Map([
  ...plugins.filter(plugin => plugin.mcp).map(plugin => [plugin.id, plugin.mcp]),
  ["google-drive", "https://drivemcp.googleapis.com/mcp/v1"],
  ["gmail", "https://gmailmcp.googleapis.com/mcp/v1"],
  ["google-calendar", "https://calendarmcp.googleapis.com/mcp/v1"],
  ["canva", "https://mcp.canva.com/mcp"],
  ["slack", "https://mcp.slack.com/mcp"],
  ["shopify", "https://setup.shopify.com/mcp"],
  ["elevenlabs", "https://api.elevenlabs.io/v1/mcp-claude-marketplace"],
  ["vidiq", "https://mcp.vidiq.com/mcp"],
  ["hubspot", "https://mcp.hubspot.com/anthropic"],
  ["granola", "https://mcp.granola.ai/mcp"],
  ["firecrawl", "https://mcp.firecrawl.dev/v2/mcp-search"],
  ["dropbox", "https://mcp.dropbox.com/claude_app_mcp"],
  ["asana", "https://mcp.asana.com/v2/mcp"],
  ["context7", "https://mcp.context7.com/mcp"],
])

// The marketplace streams one JSON record across several Next.js script tags.
// Read the data only. Never run the page's scripts or follow a supplied URL.
export function listings(html) {
  const stream = Array.from(html.matchAll(/self\.__next_f\.push\((\[1,.*?\])\)<\/script>/g), match => JSON.parse(match[1])[1]).join("")
  const line = stream.split("\n").find(row => row.includes('"items":[') && row.includes('"serverUrl":'))
  if (!line) throw new Error("Missing Claude marketplace data")
  let items
  JSON.parse(line.slice(line.indexOf(":") + 1), (key, value) => {
    if (key === "items" && Array.isArray(value) && value.some(item => item?.serverUrl)) items = value
    return value
  })
  if (!items || items.length < 100 || !items.some(item => item.rank === 1)) throw new Error("Incomplete Claude marketplace data")
  return items
}

export function selectListings(items, apps, local) {
  const names = new Map(apps.filter(app => app.package === "@executor.sh/" + app.id).map(app => [app.id, app.name]))
  const known = new Map(local.map(app => [app.id, app.name]))
  const matches = new Map()
  for (const item of items) {
    if (item.type !== "remote" || item.beta !== false || !Array.isArray(item.worksWith) || !item.worksWith.includes("claude")
      || typeof item.slug !== "string" || typeof item.title !== "string" || !item.serverUrl?.startsWith("https://")
      || !["partner", "anthropic"].includes(item.verifiedTier)) continue
    const id = item.slug.replace(/-connector$/, "")
    if (!/^[a-z0-9-]{1,80}$/.test(id) || item.title !== names.get(id)) continue
    const plugin = getPlugin(id)
    const name = plugin?.name ?? known.get(id)
    if (item.title !== (name ?? brandName(id, item.title))) continue
    if (!plugin && !(Number.isInteger(item.rank) && item.rank >= 1 && item.rank <= 25)) continue
    if (servers.has(id) && new URL(servers.get(id)).href !== new URL(item.serverUrl).href) continue
    // Conflicting store entries cannot establish a unique destination.
    matches.set(id, matches.has(id) ? null : { id, slug: item.slug, title: item.title, description: item.oneLiner, name: name ? undefined : item.title })
  }
  return [...matches.values()].filter(Boolean)
}

// OAuth discovery can name a different server. Only contact the reviewed issuer for each service.
const issuers = {
  elevenlabs: "api.us.elevenlabs.io", granola: "mcp-auth.granola.ai", firecrawl: "www.firecrawl.dev",
  dropbox: "www.dropbox.com", asana: "app.asana.com",
  "wispr-flow": "mcp-auth.wisprflow.com", airtable: "airtable.com", figma: "api.figma.com",
  github: "github.com", posthog: "oauth.posthog.com", supabase: "api.supabase.com",
  stripe: "access.stripe.com", vercel: "vercel.com", mobbin: "ujasntkfphywizsdaapi.supabase.co",
}

// Only public documentation queries. is-mcp-ok refuses the call if the server
// stops marking that exact tool read-only.
const examples = {
  context7: { call: { name: "resolve-library-id", arguments: { libraryName: "nuxt", query: "Nuxt routing" } }, expected: "/nuxt/nuxt" },
  shopify: { call: { name: "search_docs_chunks", arguments: { prompt: "Product GraphQL Admin API" } }, expected: "Product" },
}

export async function checkMcp(plugin, request = fetch) {
  const origin = new URL(plugin.mcp).origin
  const allowed = async (input, init) => {
    const url = new URL(input)
    if (url.origin !== origin && (!issuers[plugin.id] || url.origin !== "https://" + issuers[plugin.id])) throw new Error("Unreviewed issuer")
    return request(input, { ...init, redirect: "manual" })
  }
  const example = examples[plugin.id]
  try {
    const { session } = await fetchMcpSession(plugin.mcp, { fetch: allowed, calls: example ? [example.call] : [] })
    if (!session.tools.length) throw new Error("No tools")
    if (!example) return "tools/list"
    const result = session.calls[0]?.result
    if (result?.isError || !result?.content?.some(part => part.type === "text" && part.text.includes(example.expected))) {
      throw new Error("Public documentation query failed")
    }
    return "tools/call " + example.call.name
  } catch (error) {
    if (example || !(error instanceof McpFetchError) || error.status !== 401 || !error.wwwAuthenticate) throw error
    await discoverMcpAuthorization(plugin.mcp, { wwwAuthenticate: error.wwwAuthenticate, fetch: allowed })
    return "OAuth discovery"
  }
}

export async function read(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: "manual" })
  if (!response.ok) throw Object.assign(new Error("HTTP " + response.status), { status: response.status })
  return response.text()
}

async function retry(operation) {
  try {
    return await operation()
  } catch {
    await new Promise(resolve => setTimeout(resolve, 2000))
    return operation()
  }
}

export async function inspectCatalog(local, report, { download = read, probe = checkMcp, previous } = {}) {
  const [html, index] = await Promise.all([marketplace, "https://catalog.executor.sh/index.json"].map(url => retry(() => download(url))))
  const { apps } = JSON.parse(index)
  const selected = selectListings(listings(html), apps, local)
  const baseline = plugins.filter(plugin => plugin.claude)
  const missing = baseline.filter(plugin => !selected.some(item => item.id === plugin.id))
  if (missing.length > baseline.length / 2) throw new Error("Too few known listings. Keeping the last catalog.")
  for (const plugin of missing) report(plugin.id, "Claude", "Listing or publisher changed", true)

  const updates = { version: 1, listings: [], unavailable: [] }
  for (const item of selected) {
    const { id, title, slug, description, name } = item
    const page = await retry(() => download(marketplace + "/" + slug)).catch(error => {
      if (error.status === 404 || error.status === 410) return ""
      throw error
    })
    if (!page.includes("<title>" + title + " plugin | Claude by Anthropic</title>")) {
      report(id, "Claude", "Listing title changed", true)
      continue
    }
    updates.listings.push({ id, slug, description, name })
    const known = getPlugin(id) || previous?.listings.some(item => item.id === id)
    report(id, "Claude", known ? "Listing matched" : "New partner listing")
  }

  for (const [id, mcp] of servers) {
    if (!getPlugin(id)?.mcp && !updates.listings.some(item => item.id === id)) {
      if (previous?.unavailable.includes(id)) updates.unavailable.push(id)
      continue
    }
    try {
      report(id, "MCP", await retry(() => probe({ id, mcp })))
    } catch (error) {
      const gone = error instanceof McpFetchError && [404, 410].includes(error.status)
      if (gone || previous?.unavailable.includes(id)) {
        updates.unavailable.push(id)
        updates.listings = updates.listings.filter(item => item.id !== id)
      }
      report(id, "MCP", gone ? "Endpoint retired" : "Could not verify access", true)
    }
  }
  for (const { id } of previous?.listings ?? []) {
    if (!updates.listings.some(item => item.id === id)) report(id, "Claude", "Listing removed")
  }
  const remaining = baseline.filter(plugin => updates.listings.some(item => item.id === plugin.id))
  if (remaining.length < baseline.length / 2) throw new Error("Too few matching pages. Keeping the last catalog.")

  // Chat providers can challenge automated clients. A 200 only proves that
  // the route responds, and a challenge says nothing about installation.
  const chats = pluginSetup(["gmail"]).links
  const install = pluginSetup(["notion"]).links.ChatGPT
  for (const [provider, link] of Object.entries({ ...chats, "ChatGPT install": install })) {
    try {
      await retry(() => download(link))
      report("chat", provider, "URL reachable")
    } catch (error) {
      const blocked = [401, 403, 429].includes(error.status)
      report("chat", provider, blocked ? "Automated access blocked" : "Could not reach URL", !blocked)
      if (link === install) updates.notionInstall = ![404, 410].includes(error.status) && previous?.notionInstall !== false
    }
  }
  const docs = await retry(() => download("https://www.notion.com/help/notion-mcp"))
  const url = "https://chatgpt.com/plugins/" + getPlugin("notion").chatgpt + "?install=&amp;prompt="
  updates.notionInstall = updates.notionInstall !== false && docs.includes(url)
  report("notion", "ChatGPT", updates.notionInstall ? "Install link in provider documentation" : "Install link changed", !updates.notionInstall)
  return parse(catalogFeed, updates)
}
