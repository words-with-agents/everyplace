import { Readable } from "node:stream"
import { discoverMcpAuthorization, fetchMcpSession, McpFetchError } from "is-mcp-ok"
import { parse } from "valibot"
import { catalogCheck, catalogFeed } from "../shared/plugin-catalog.ts"
import { getPlugin, githubRepository, openaiPluginId, plugins, pluginSetup, registryName } from "../packages/ai-plugins/src/index.ts"

export const marketplace = "https://claude.com/marketplace/plugins"

// These marketplace servers are pinned for verification only. They are never
// imported into a user's workspace or fetched from a URL supplied by the feed.
export const servers = new Map([
  ...plugins.flatMap(plugin => plugin.mcp ? [[plugin.id, plugin.mcp]] : []),
  ["gmail", "https://gmailmcp.googleapis.com/mcp/v1"],
  ["slack", "https://mcp.slack.com/mcp"],
  ["google-drive", "https://drivemcp.googleapis.com/mcp/v1"],
  ["google-calendar", "https://calendarmcp.googleapis.com/mcp/v1"],
  ["canva", "https://mcp.canva.com/mcp"],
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
function records(html) {
  return Array.from(html.matchAll(/self\.__next_f\.push\((\[1,.*?\])\)<\/script>/g), match => JSON.parse(match[1])[1]).join("")
    .split("\n")
}

export function listings(html) {
  const line = records(html).find(row => row.includes('"items":[') && row.includes('"serverUrl":'))
  if (!line) throw new Error("Missing Claude marketplace data")
  let directory
  JSON.parse(line.slice(line.indexOf(":") + 1), (_, value) => {
    if (Array.isArray(value?.items) && value.items.some(item => item?.serverUrl)) directory = value
    return value
  })
  if (!directory || directory.items.length < 100 || !directory.items.some(item => item.rank === 1)
    || !Array.isArray(directory.plugins) || !directory.plugins.length) throw new Error("Incomplete Claude marketplace data")
  return directory
}

// Claude publishes connectors and plugins in separate lists. They may share
// a catalog ID, but each has its own verification flag and marketplace page.
export function selectListings({ items, plugins }) {
  const matches = new Map()
  function add(item, kind, description) {
    const { slug, title } = item
    if (typeof slug !== "string" || !/^[a-z0-9-]{1,80}$/.test(slug) || !title) return
    const id = kind === "plugin" ? slug : slug.replace(/-connector$/, "")
    if (kind !== "plugin" && servers.has(id) && (!item.serverUrl || new URL(servers.get(id)).href !== new URL(item.serverUrl).href)) return
    const rank = Number.isSafeInteger(item.rank) && item.rank > 0 ? item.rank : undefined
    matches.set(slug, matches.has(slug) ? null : { id, slug, name: title, description, rank, kind, tier: item.verifiedTier })
  }
  for (const item of items) {
    if (!["partner", "anthropic"].includes(item.verifiedTier) || !["remote", "local"].includes(item.type)) continue
    if (item.serverUrl && !item.serverUrl.startsWith("https://")) continue
    add(item, item.type === "local" ? "desktop" : undefined, item.oneLiner)
  }
  for (const plugin of plugins) {
    if (plugin.anthropicVerified === true) add(plugin, "plugin", plugin.subheading || "Claude plugin")
  }
  return [...matches.values()].filter(Boolean)
}

export const openai = "https://openai.com/business/plugins/"

// The HTML only contains the first page of each category. The public sitemaps
// enumerate every slug. Rebuild URLs on the known origin and check the total.
export async function openaiListings(html, download) {
  const line = records(html).find(row => row.includes('"initialResults":') && row.includes('"business/plugins/'))
  const groups = line && JSON.parse(line.slice(line.indexOf(":") + 1))[3]?.initialResults
  const main = groups?.[0]
  if (!main?.items?.length || !Number.isSafeInteger(main.total)) throw new Error("Missing OpenAI directory")
  const index = await retry(() => download("https://openai.com/sitemap.xml"))
  const categories = new Set(Array.from(index.matchAll(/<loc>https:\/\/openai\.com\/sitemap\.xml\/(plugins-[a-z0-9-]+)\/<\/loc>/g), m => m[1]))
  const ids = new Set()
  for (const category of categories) {
    const xml = await retry(() => download("https://openai.com/sitemap.xml/" + category + "/"))
    const paths = xml.matchAll(/<loc>https:\/\/openai\.com\/business\/plugins\/([a-z0-9-]{1,80})\/<\/loc>/g)
    for (const [, id] of paths) ids.add(id)
  }
  if (ids.size !== main.total) throw new Error("Incomplete OpenAI sitemaps")

  const cards = new Map()
  for (const group of groups) {
    for (const [i, { slug, layout }] of group.items.entries()) {
      if (!slug?.startsWith("business/plugins/") || layout?.__typename !== "layoutApps") continue
      const id = slug.slice("business/plugins/".length)
      if (!ids.has(id)) throw new Error("OpenAI directory and sitemaps disagree")
      const prior = cards.get(id)
      if (!layout.id || prior === null || (prior && (prior.id !== layout.id || prior.appName !== layout.appName))) cards.set(id, null)
      else if (!prior) cards.set(id, { ...layout, rank: group === main ? i + 1 : undefined })
    }
  }
  const selected = []
  for (const id of ids) {
    const card = cards.get(id)
    if (card !== null) selected.push({ id, name: card?.appName, description: card?.shortDescription, rank: card?.rank })
  }
  return { selected, total: ids.size }
}

// React escapes text in titles and headings. Read plain text only.
function plainText(text) {
  const entities = { amp: "&", quot: '"', "#x27": "'", "#39": "'", lt: "<", gt: ">" }
  return text?.replace(/&(amp|quot|#x27|#39|lt|gt);/g, (_, key) => entities[key])
}

export function installId(html, title) {
  const label = plainText(html.match(/<title>([^<]+) for ChatGPT [|] OpenAI<\/title>/)?.[1])
  if (!label || (label !== title && label !== title + " plugin")) return
  const links = html.matchAll(/href="https:\/\/chatgpt\.com\/plugins\/([a-zA-Z0-9_]+)(?:\?install(?:&amp;|&)prompt=|"[^>]*data-analytics="apps-page-hero-add-app")/g)
  const ids = new Set(Array.from(links, match => match[1]))
  const [id] = ids
  if (ids.size === 1 && openaiPluginId.test(id)) return id
}

// A challenge says nothing about installation. Only retire confirmed removals.
async function checkChat(id, provider, link, download, report) {
  try {
    await retry(() => download(link))
    report(id, provider, "URL reachable")
    return true
  } catch (error) {
    const blocked = [401, 403, 429].includes(error.status)
    report(id, provider, blocked ? "Automated access blocked" : "Could not reach URL", !blocked)
    if ([404, 410].includes(error.status)) return false
  }
}

async function checkStore(provider, selected, prior, download, report) {
  // Bound requests while keeping feed order independent of network latency.
  const pages = Readable.from(selected).map(async ({ id, name, description, slug, tier, rank, kind }) => {
    const key = slug ?? id
    const url = slug ? marketplace + "/" + slug : openai + id + "/"
    let page
    try {
      page = await retry(() => download(url))
    } catch (error) {
      report(id, provider, "Listing unavailable", true)
      if ([404, 410].includes(error.status)) prior.delete(key)
      return prior.get(key)
    }
    if (slug) {
      const title = plainText(page.match(/<title>([^<]+) [|] Claude by Anthropic<\/title>/)?.[1])
      // Plugin names in the index can be manifest IDs such as "plugin-dev".
      if (kind === "plugin" && title && page.includes('rel="canonical" href="' + url + '"')) name = title
      else if (kind === "plugin" || title !== name + " plugin") {
        report(slug, provider, "Listing title or canonical URL changed", true)
        return
      }
      report(id, provider, "Listing matched")
      return { id, name, description, slug, tier, rank, kind }
    }
    const heading = page.match(/<h1[^>]*>([^<]+)<\/h1>(?:<p[^>]*>([^<]+)<\/p>)?/)
    name ??= plainText(heading?.[1])
    description ??= plainText(heading?.[2])
    const pluginId = name && installId(page, name)
    if (!pluginId || !description) {
      report(id, provider, "Title or install link unmatched", true)
      return
    }
    if (prior.has(id) && prior.get(id).pluginId !== pluginId) report(id, provider, "Install ID changed", true)
    const link = pluginSetup([id], [{ id, name: id, chatgpt: pluginId }]).links.ChatGPT
    if (await checkChat(id, "ChatGPT install", link, download, report) === false) {
      prior.delete(id)
      return
    }
    report(id, provider, "Listing matched")
    return { id, name, description, pluginId, rank }
  }, { concurrency: 8 })
  const result = (await pages.toArray()).filter(Boolean)
  const current = new Set(selected.map(item => item.slug ?? item.id))
  for (const key of prior.keys()) {
    if (!current.has(key)) report(key, provider, "Listing removed")
  }
  return result
}

async function checkClaude(prior, download, report) {
  const html = await retry(() => download(marketplace))
  const directory = listings(html)
  const selected = selectListings(directory)
  report("directory", "Claude", directory.items.length + " connectors, " + directory.plugins.length + " plugins, " + selected.length + " verified")
  const baseline = plugins.filter(plugin => plugin.claude)
  const missing = baseline.filter(plugin => !selected.some(item => item.slug === plugin.claude))
  if (missing.length > baseline.length / 2) throw new Error("Too few known listings")
  for (const plugin of missing) report(plugin.id, "Claude", "Listing or publisher changed", true)
  const previous = [...prior.values()]
  const result = await checkStore("Claude", selected, prior, download, report)
  // Losing the plugin verification field alone can leave most of the directory intact.
  for (const isPlugin of [true, false]) {
    const count = entries => entries.filter(item => (item.kind === "plugin") === isPlugin).length
    if (count(result) < Math.max(count(previous), count(selected)) / 2) throw new Error("Too few matching Claude pages")
  }
  const remaining = baseline.filter(plugin => result.some(item => item.slug === plugin.claude))
  if (remaining.length < baseline.length / 2) throw new Error("Too few known Claude pages")
  return parse(catalogFeed.entries.listings, result)
}

async function checkOpenAI(prior, download, report) {
  const html = await retry(() => download(openai))
  const { selected, total } = await openaiListings(html, download)
  report("directory", "OpenAI", total + " entries, " + selected.length + " candidates")
  const minimum = Math.max(5, prior.size / 2, total / 2)
  const result = await checkStore("OpenAI", selected, prior, download, report)
  if (result.length < minimum) throw new Error("Too few matching OpenAI pages")
  return parse(catalogFeed.entries.openai, result)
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
  const options = { signal: AbortSignal.timeout(20000), redirect: "manual" }
  let response = await fetch(url, options)
  // GitHub resolves renamed repositories by numeric ID. No other redirects.
  const location = response.headers.get("location")
  if (response.status === 301 && url.startsWith("https://api.github.com/repos/")
    && /^https:\/\/api\.github\.com\/repositories\/\d+$/.test(location)) {
    response = await fetch(location, options)
  }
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

// A registry search also returns community wrappers. Require both the pinned
// endpoint and a publisher namespace controlled by its domain.
export function registryListing(entries, mcp) {
  const host = new URL(mcp).hostname
  const matches = entries.filter(({ server, _meta }) => {
    const official = _meta?.["io.modelcontextprotocol.registry/official"]
    if (official?.status !== "active" || official.isLatest !== true || !registryName.test(server.name)) return false
    const domain = server.name.split("/")[0].split(".").reverse().join(".")
    return (host === domain || host.endsWith("." + domain))
      && server.remotes?.some(remote => remote.type === "streamable-http" && remote.url === mcp)
  })
  if (matches.length === 1) return matches[0].server
}

async function publicSources(id, mcp, previous, download, report) {
  let registry
  let repo = id === "github" ? "github/github-mcp-server" : undefined
  try {
    const data = await download("https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&search=" + id)
    const server = registryListing(JSON.parse(data).servers, mcp)
    if (server) {
      registry = parse(catalogCheck.entries.registry, server.name)
      report(id, "MCP Registry", "Publisher and endpoint matched")
      const source = server.repository
      if (source?.source === "github" && source.url?.startsWith("https://github.com/")) {
        const path = source.url.slice("https://github.com/".length)
        if (githubRepository.test(path)) repo ??= path
      }
    } else if (previous?.registry) report(id, "MCP Registry", "Publisher or endpoint changed", true)
  } catch {
    report(id, "MCP Registry", "Registry unavailable")
    registry = previous?.registry
    repo ??= previous?.github?.repo
  }
  if (!repo) return { registry }
  try {
    const data = JSON.parse(await download("https://api.github.com/repos/" + repo))
    if (githubRepository.test(data.full_name) && data.full_name.split("/")[0] === repo.split("/")[0]
      && data.private === false && data.fork === false && data.archived === false && data.disabled === false) {
      const github = parse(catalogCheck.entries.github, { repo: data.full_name, stars: data.stargazers_count, pushedAt: data.pushed_at })
      report(id, "GitHub", "Public repository active")
      return { registry, github }
    }
    report(id, "GitHub", "Repository changed or archived", true)
  } catch (error) {
    const gone = [404, 410].includes(error.status)
    report(id, "GitHub", "Repository unavailable", gone)
    if (!gone && previous?.github?.repo === repo) return { registry, github: previous.github }
  }
  return { registry }
}

export async function inspectCatalog(report, { download = read, probe = checkMcp, previous } = {}) {
  const updates = { version: 1, unavailable: [], checks: [] }
  // Store checks delete confirmed retirements from these fallback snapshots.
  const claudePrior = new Map(previous?.listings.map(item => [item.slug, item]))
  const openaiPrior = new Map(previous?.openai?.map(item => [item.id, item]))
  try {
    updates.listings = await checkClaude(claudePrior, download, report)
  } catch (error) {
    if (!claudePrior.size) throw error
    updates.listings = [...claudePrior.values()]
    report("directory", "Claude", "Keeping previous listings", true)
  }
  try {
    updates.openai = await checkOpenAI(openaiPrior, download, report)
  } catch {
    updates.openai = previous?.openai && [...openaiPrior.values()]
    report("directory", "OpenAI", "Keeping previous listings", true)
  }

  const listed = new Set([...updates.listings, ...(updates.openai ?? [])].map(item => item.id))
  for (const [id, mcp] of servers) {
    if (!getPlugin(id) && !listed.has(id)) {
      if (previous?.unavailable.includes(id)) updates.unavailable.push(id)
      continue
    }
    const last = previous?.checks?.find(item => item.id === id)
    const check = { id, ...await publicSources(id, mcp, last, download, report) }
    try {
      check.step = await retry(() => probe({ id, mcp }))
      report(id, "MCP", check.step)
    } catch (error) {
      const gone = error instanceof McpFetchError && [404, 410].includes(error.status)
      if (gone || previous?.unavailable.includes(id)) updates.unavailable.push(id)
      report(id, "MCP", gone ? "Endpoint retired" : "Could not verify access", true)
    }
    updates.checks.push(check)
  }

  for (const [provider, link] of Object.entries(pluginSetup(["gmail"]).links)) {
    await checkChat("chat", provider, link, download, report)
  }
  const install = pluginSetup(["notion"]).links.ChatGPT
  const reachable = await checkChat("notion", "ChatGPT install", install, download, report)
  updates.notionInstall = reachable ?? previous?.notionInstall ?? true
  try {
    const docs = await retry(() => download("https://www.notion.com/help/notion-mcp"))
    const url = "https://chatgpt.com/plugins/" + getPlugin("notion").chatgpt + "?install=&amp;prompt="
    updates.notionInstall &&= docs.includes(url)
    report("notion", "ChatGPT", updates.notionInstall ? "Install link in provider documentation" : "Install link changed", !updates.notionInstall)
  } catch {
    updates.notionInstall &&= previous?.notionInstall ?? false
    report("notion", "ChatGPT", "Provider documentation unavailable", true)
  }
  return parse(catalogFeed, updates)
}
