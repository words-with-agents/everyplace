import { discoverMcpAuthorization, fetchMcpSession, McpFetchError } from "is-mcp-ok"
import { parse } from "valibot"
import { catalogCheck, catalogFeed } from "../shared/plugin-catalog.ts"
import { brandName, getPlugin, githubRepository, openaiPluginId, plugins, pluginSetup, registryName } from "../packages/ai-plugins/src/index.ts"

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
  let items
  JSON.parse(line.slice(line.indexOf(":") + 1), (key, value) => {
    if (key === "items" && Array.isArray(value) && value.some(item => item?.serverUrl)) items = value
    return value
  })
  if (!items || items.length < 100 || !items.some(item => item.rank === 1)) throw new Error("Incomplete Claude marketplace data")
  return items
}

function identities(apps, local) {
  const names = new Map()
  for (const app of apps) {
    if (app.package === "@executor.sh/" + app.id) names.set(app.id, names.has(app.id) ? null : app.name)
  }
  const known = new Map(local.map(app => [app.id, app.name]))
  return (id, title) => {
    if (!/^[a-z0-9-]{1,80}$/.test(id) || !title || title !== names.get(id)) return
    const name = getPlugin(id)?.name ?? known.get(id)
    if (title === (name ?? brandName(id, title))) return { id, name: name ? undefined : title }
  }
}

export function selectListings(items, apps, local) {
  const identify = identities(apps, local)
  const matches = new Map()
  for (const item of items) {
    if (item.type !== "remote" || item.beta !== false || !Array.isArray(item.worksWith) || !item.worksWith.includes("claude")
      || typeof item.slug !== "string" || typeof item.title !== "string" || !item.serverUrl?.startsWith("https://")
      || !["partner", "anthropic"].includes(item.verifiedTier)) continue
    const id = item.slug.replace(/-connector$/, "")
    const match = identify(id, item.title)
    if (!match) continue
    if (!getPlugin(id) && !(Number.isInteger(item.rank) && item.rank >= 1 && item.rank <= 25)) continue
    if (servers.has(id) && new URL(servers.get(id)).href !== new URL(item.serverUrl).href) continue
    // Conflicting store entries cannot establish a unique destination.
    matches.set(id, matches.has(id) ? null : { ...match, slug: item.slug, tier: item.verifiedTier, title: item.title, description: item.oneLiner })
  }
  return [...matches.values()].filter(Boolean)
}

export const openai = "https://openai.com/business/plugins/"

export function openaiListings(html, apps, local, existing) {
  const line = records(html).find(row => row.includes('"initialResults":') && row.includes('"business/plugins/'))
  const groups = line && JSON.parse(line.slice(line.indexOf(":") + 1))[3]?.initialResults
  if (!groups?.[0]?.items?.length) throw new Error("Missing OpenAI directory")
  const identify = identities(apps, local)
  const matches = new Map()
  for (const group of groups) {
    for (const { slug, layout } of group.items) {
      if (!slug?.startsWith("business/plugins/") || layout?.__typename !== "layoutApps") continue
      const id = slug.slice("business/plugins/".length)
      // Only the main featured list can introduce an app on its own.
      if (group !== groups[0] && !matches.has(id) && !getPlugin(id) && !existing.has(id)) continue
      const match = identify(id, layout.appName)
      const prior = matches.get(id)
      if (!match || !layout.id || prior === null || (prior && prior.key !== layout.id)) matches.set(id, null)
      else matches.set(id, { ...match, key: layout.id, title: layout.appName, description: layout.shortDescription })
    }
  }
  const found = [...matches.values()].filter(Boolean)
  if (found.filter(item => getPlugin(item.id)).length < 5) throw new Error("Incomplete OpenAI directory")
  return found
}

export function installId(html, title) {
  if (!html.includes("<title>" + title + " plugin for ChatGPT | OpenAI</title>")) return
  const links = html.matchAll(/href="https:\/\/chatgpt\.com\/plugins\/([a-zA-Z0-9_]+)\?install(?:&amp;|&)prompt=/g)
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
  const result = []
  for (const { id, title, name, description, slug, tier } of selected) {
    const url = slug ? marketplace + "/" + slug : openai + id + "/"
    let page
    try {
      page = await retry(() => download(url))
    } catch (error) {
      if ([404, 410].includes(error.status)) prior.delete(id)
      else if (prior.has(id)) result.push(prior.get(id))
      report(id, provider, "Listing unavailable", true)
      continue
    }
    if (slug) {
      if (!page.includes("<title>" + title + " plugin | Claude by Anthropic</title>")) {
        report(id, provider, "Listing title changed", true)
        continue
      }
      result.push({ id, name, description, slug, tier })
    } else {
      const pluginId = installId(page, title)
      if (!pluginId) {
        report(id, provider, "Install link missing or ambiguous", true)
        continue
      }
      if (prior.has(id) && prior.get(id).pluginId !== pluginId) report(id, provider, "Install ID changed", true)
      const link = pluginSetup([id], [{ id, name: title, chatgpt: pluginId }]).links.ChatGPT
      if (await checkChat(id, "ChatGPT install", link, download, report) === false) {
        prior.delete(id)
        continue
      }
      result.push({ id, name, description, pluginId })
    }
    report(id, provider, "Listing matched")
  }
  for (const id of prior.keys()) {
    if (!selected.some(item => item.id === id)) report(id, provider, "Listing removed")
  }
  return result
}

async function checkClaude(apps, local, prior, download, report) {
  const html = await retry(() => download(marketplace))
  const selected = selectListings(listings(html), apps, local)
  const baseline = plugins.filter(plugin => plugin.claude)
  const missing = baseline.filter(plugin => !selected.some(item => item.id === plugin.id))
  if (missing.length > baseline.length / 2) throw new Error("Too few known listings")
  for (const plugin of missing) report(plugin.id, "Claude", "Listing or publisher changed", true)
  const result = await checkStore("Claude", selected, prior, download, report)
  const remaining = baseline.filter(plugin => result.some(item => item.id === plugin.id))
  if (remaining.length < baseline.length / 2) throw new Error("Too few matching Claude pages")
  return parse(catalogFeed.entries.listings, result)
}

async function checkOpenAI(apps, local, claude, prior, download, report) {
  const existing = new Set([...claude.map(item => item.id), ...prior.keys()])
  const html = await retry(() => download(openai))
  const selected = openaiListings(html, apps, local, existing)
  const minimum = Math.max(5, prior.size / 2)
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

export async function inspectCatalog(local, report, { download = read, probe = checkMcp, previous } = {}) {
  const { apps } = JSON.parse(await retry(() => download("https://catalog.executor.sh/index.json")))
  const updates = { version: 1, unavailable: [], checks: [] }
  // Store checks delete confirmed retirements from these fallback snapshots.
  const claudePrior = new Map(previous?.listings.map(item => [item.id, item]))
  const openaiPrior = new Map(previous?.openai?.map(item => [item.id, item]))
  try {
    updates.listings = await checkClaude(apps, local, claudePrior, download, report)
  } catch (error) {
    if (!claudePrior.size) throw error
    updates.listings = [...claudePrior.values()]
    report("directory", "Claude", "Keeping previous listings", true)
  }
  try {
    updates.openai = await checkOpenAI(apps, local, updates.listings, openaiPrior, download, report)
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
