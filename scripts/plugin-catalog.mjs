import { Readable } from "node:stream"
import { discoverMcpAuthorization, fetchMcpSession, McpFetchError } from "is-mcp-ok"
import { parse } from "valibot"
import { documentedServer, publishedServer } from "./docs-plugin-catalog.mjs"
import { publicRequest, publicUrl } from "./public-plugin-catalog.mjs"
import { catalogCheck, catalogFeed } from "../shared/plugin-catalog.ts"
import { getPlugin, githubRepository, openaiPluginId, plugins, pluginSetup, publicCatalog, registryName } from "../packages/ai-plugins/src/index.ts"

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
    const endpoint = !kind && item.type === "remote" ? item.serverUrl : undefined
    matches.set(slug, matches.has(slug) ? null : { id, slug, name: title, description, rank, kind, tier: item.verifiedTier, endpoint })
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
export async function openaiListings(html, download, { retryDelayMs = 2000 } = {}) {
  const line = records(html).find(row => row.includes('"initialResults":') && row.includes('"business/plugins/'))
  const groups = line && JSON.parse(line.slice(line.indexOf(":") + 1))[3]?.initialResults
  const main = groups?.[0]
  if (!main?.items?.length || !Number.isSafeInteger(main.total)) throw new Error("Missing OpenAI directory")
  const index = await retry(() => download("https://openai.com/sitemap.xml"), retryDelayMs)
  const categories = new Set(Array.from(index.matchAll(/<loc>https:\/\/openai\.com\/sitemap\.xml\/(plugins-[a-z0-9-]+)\/<\/loc>/g), m => m[1]))
  const xmls = await Readable.from([...categories]).map(
    category => retry(() => download("https://openai.com/sitemap.xml/" + category + "/"), retryDelayMs),
    { concurrency: 6 },
  ).toArray()
  const ids = new Set()
  for (const xml of xmls) {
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
async function checkChat(id, provider, link, download, report, retryDelayMs) {
  try {
    await retry(() => download(link), retryDelayMs)
    report(id, provider, "URL reachable")
    return true
  } catch (error) {
    const blocked = [401, 403, 429].includes(error.status)
    report(id, provider, blocked ? "Automated access blocked" : "Could not reach URL", !blocked)
    if ([404, 410].includes(error.status)) return false
  }
}

async function checkStore(provider, selected, prior, download, report, retryDelayMs) {
  let incomplete = false
  // Bound requests while keeping feed order independent of network latency.
  const pages = Readable.from(selected).map(async ({ id, name, description, slug, tier, rank, kind, endpoint }) => {
    const key = slug ?? id
    const url = slug ? marketplace + "/" + slug : openai + id + "/"
    let page
    try {
      page = await retry(() => download(url), retryDelayMs)
    } catch (error) {
      report(id, provider, "Listing unavailable", true)
      if ([404, 410].includes(error.status)) prior.delete(key)
      else incomplete = true
      const saved = prior.get(key)
      return saved && { ...saved, endpoint: undefined, publisher: undefined }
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
      return { id, name, description, slug, tier, rank, kind, endpoint }
    }
    const heading = page.match(/<h1[^>]*>([^<]+)<\/h1>(?:<p[^>]*>([^<]+)<\/p>)?/)
    name ??= plainText(heading?.[1])
    description ??= plainText(heading?.[2])
    const pluginId = name && installId(page, name)
    if (!pluginId || !description) {
      incomplete = true
      report(id, provider, "Title or install link unmatched", true)
      return
    }
    if (prior.has(id) && prior.get(id).pluginId !== pluginId) report(id, provider, "Install ID changed", true)
    const link = pluginSetup([id], [{ id, name: id, chatgpt: pluginId }]).links.ChatGPT
    if (await checkChat(id, "ChatGPT install", link, download, report, retryDelayMs) === false) {
      prior.delete(id)
      return
    }
    report(id, provider, "Listing matched")
    const website = page.match(/<a href="(https:\/\/[^"]+)"[^>]*aria-label="Website /)?.[1]
    const publisher = publicUrl(website)?.origin
    return { id, name, description, pluginId, rank, publisher }
  }, { concurrency: 8 })
  const result = (await pages.toArray()).filter(Boolean)
  const current = new Set(selected.map(item => item.slug ?? item.id))
  for (const key of prior.keys()) {
    if (!current.has(key)) report(key, provider, "Listing removed")
  }
  return { result, incomplete }
}

async function checkClaude(prior, download, report, retryDelayMs) {
  const html = await retry(() => download(marketplace), retryDelayMs)
  const directory = listings(html)
  const selected = selectListings(directory)
  report("directory", "Claude", directory.items.length + " connectors, " + directory.plugins.length + " plugins, " + selected.length + " verified")
  const baseline = plugins.filter(plugin => plugin.claude)
  const missing = baseline.filter(plugin => !selected.some(item => item.slug === plugin.claude))
  if (missing.length > baseline.length / 2) throw new Error("Too few known listings")
  for (const plugin of missing) report(plugin.id, "Claude", "Listing or publisher changed", true)
  const previous = [...prior.values()]
  const { result } = await checkStore("Claude", selected, prior, download, report, retryDelayMs)
  // Losing the plugin verification field alone can leave most of the directory intact.
  for (const isPlugin of [true, false]) {
    const count = entries => entries.filter(item => (item.kind === "plugin") === isPlugin).length
    if (count(result) < Math.max(count(previous), count(selected)) / 2) throw new Error("Too few matching Claude pages")
  }
  const remaining = baseline.filter(plugin => result.some(item => item.slug === plugin.claude))
  if (remaining.length < baseline.length / 2) throw new Error("Too few known Claude pages")
  return result
}

async function checkOpenAI(prior, download, report, retryDelayMs) {
  const html = await retry(() => download(openai), retryDelayMs)
  const { selected, total } = await openaiListings(html, download, { retryDelayMs })
  report("directory", "OpenAI", total + " entries, " + selected.length + " candidates")
  const minimum = Math.max(5, prior.size / 2, total / 2)
  const { result, incomplete } = await checkStore("OpenAI", selected, prior, download, report, retryDelayMs)
  if (result.length < minimum) throw new Error("Too few matching OpenAI pages")
  return { result, incomplete }
}

// Keep pinned servers on their reviewed issuers. New connectors can only read standard metadata across origins.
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

export async function checkMcp(plugin, request = publicRequest) {
  const origin = new URL(plugin.mcp).origin
  const pinned = servers.get(plugin.id) === plugin.mcp
  const signal = AbortSignal.timeout(15000)
  const allowed = async (input, init) => {
    const url = new URL(input)
    if (url.origin !== origin) {
      const metadata = (init.method ?? "GET") === "GET" && /^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/|$)/.test(url.pathname)
      const reviewed = issuers[plugin.id] && url.origin === "https://" + issuers[plugin.id]
      if (pinned ? !reviewed : !metadata) throw new Error("Unreviewed issuer")
    }
    return request(input, { ...init, redirect: "manual" })
  }
  const example = pinned && examples[plugin.id]
  try {
    const { session } = await fetchMcpSession(plugin.mcp, { fetch: allowed, signal, calls: example ? [example.call] : [] })
    if (!session.tools.length) throw new Error("No tools")
    if (!example) return "tools/list"
    const result = session.calls[0]?.result
    if (result?.isError || !result?.content?.some(part => part.type === "text" && part.text.includes(example.expected))) {
      throw new Error("Public documentation query failed")
    }
    return "tools/call " + example.call.name
  } catch (error) {
    if (example || !(error instanceof McpFetchError) || ![401, 403].includes(error.status)) throw error
    if (pinned && !error.wwwAuthenticate) throw error
    try {
      await discoverMcpAuthorization(plugin.mcp, { wwwAuthenticate: error.wwwAuthenticate, fetch: allowed, signal })
      return "OAuth discovery"
    } catch (failure) {
      if (pinned) throw failure
      return "HTTP response"
    }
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

async function retry(operation, delayMs = 2000) {
  try {
    return await operation()
  } catch {
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs))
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

// A developer website is not itself an MCP URL. Use only a single active
// server in that exact publisher namespace with a matching public host.
async function publisherServer(domain, download) {
  const namespace = domain.split(".").reverse().join(".") + "/"
  const url = "https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&search=" + encodeURIComponent(namespace)
  const { servers, metadata } = JSON.parse(await download(url))
  if (metadata?.nextCursor) return
  const matches = servers.filter(({ server }) => server.name.startsWith(namespace))
  if (matches.length !== 1) return
  const remotes = matches[0].server.remotes?.filter(remote => remote.type === "streamable-http")
  if (remotes?.length !== 1) return
  const mcp = remotes[0].url
  if (publicUrl(mcp) && !/[{}]/.test(mcp) && registryListing(matches, mcp)) {
    return { mcp, registry: parse(catalogCheck.entries.registry, matches[0].server.name) }
  }
}

async function openaiServer(key, chatgpt, { origin, domain, unique }, { documentation, download, report }) {
  try {
    const reviewed = await documentedServer(key, chatgpt, domain, documentation)
    if (reviewed) return reviewed
    if (!unique) return
    const registered = await publisherServer(domain, download).catch(() => {
      report(key, "MCP Registry", "Registry unavailable")
    })
    if (registered) return registered
    const published = await publishedServer(origin, documentation)
    if (published) return { ...published, automatic: true }
  } catch {
    report(key, "Provider docs", "Could not confirm documentation")
  }
}

async function publicChecks(feed, endpoints, publishers, options) {
  const { probe, report } = options
  const checks = []
  const probes = new Map()
  const catalog = publicCatalog([], feed)
  await Readable.from(catalog).forEach(async ({ id, storeId, claude, chatgpt }) => {
    if (servers.has(id)) return
    const endpoint = endpoints.get(claude)
    const key = endpoint ? claude : storeId ?? id
    const publisher = publishers.get(key)
    const match = endpoint ? { mcp: endpoint } : chatgpt && publisher && await openaiServer(key, chatgpt, publisher, options)
    if (!match) return
    const { mcp, registry } = match
    const source = endpoint ? "Claude" : registry ? "MCP Registry" : "Provider docs"
    let step = match.step
    if (mcp) {
      const url = publicUrl(mcp)
      if (!url) return
      const probeId = (endpoint ? "connector:" : "openai:") + key
      if (!probes.has(url.href)) probes.set(url.href, probe({ id: probeId, mcp }).catch(() => undefined))
      step = await probes.get(url.href)
      if (match.automatic && (!step || step === "HTTP response")) return
    }
    report(key, source === "Claude" ? "Claude MCP" : source, step ?? "Could not verify access")
    checks.push({ id: key, step, registry, source })
  }, { concurrency: 12 })
  return checks.sort((a, b) => a.id.localeCompare(b.id, "en") || a.source.localeCompare(b.source, "en"))
}

export async function inspectCatalog(report, { download = read, documentation, probe = checkMcp, previous, retryDelayMs = 2000 } = {}) {
  const updates = { version: 1, unavailable: [], checks: [] }
  // Keep discovery inputs in memory only. Never probe a URL from a saved feed.
  const endpoints = new Map()
  const publishers = new Map()
  // Store checks delete confirmed retirements from these fallback snapshots.
  const claudePrior = new Map(previous?.listings.map(item => [item.slug, item]))
  const openaiPrior = new Map(previous?.openai?.map(item => [item.id, item]))
  try {
    const result = await checkClaude(claudePrior, download, report, retryDelayMs)
    updates.listings = parse(catalogFeed.entries.listings, result)
    for (const item of result) if (item.endpoint) endpoints.set(item.slug, item.endpoint)
  } catch (error) {
    if (!claudePrior.size) throw error
    updates.listings = [...claudePrior.values()]
    report("directory", "Claude", "Keeping previous listings", true)
  }
  try {
    const { result, incomplete } = await checkOpenAI(openaiPrior, download, report, retryDelayMs)
    updates.openai = parse(catalogFeed.entries.openai, result)
    // A missing page can hide a shared domain. Exact installation matches
    // on other pages are still safe to check against reviewed documentation.
    if (incomplete) report("directory", "OpenAI", "Incomplete publisher list", true)
    const sites = result.filter(item => item.publisher)
    // An unparsed website can belong to any domain, even on a valid listing.
    const knownPublishers = !incomplete && sites.length === result.length
    const groups = Map.groupBy(sites, item => new URL(item.publisher).hostname.replace(/^www\./, ""))
    for (const [domain, items] of groups) {
      const unique = knownPublishers && items.length === 1
      for (const item of items) publishers.set(item.id, { origin: item.publisher, domain, unique })
    }
  } catch {
    updates.openai = previous?.openai && [...openaiPrior.values()]
    report("directory", "OpenAI", "Keeping previous listings", true)
  }

  const listed = new Set([...updates.listings, ...(updates.openai ?? [])].map(item => item.id))
  const pinnedResults = await Readable.from([...servers]).map(async ([id, mcp]) => {
    if (!getPlugin(id) && !listed.has(id)) {
      return { unavailable: previous?.unavailable.includes(id) ? id : undefined, notes: [] }
    }
    const notes = []
    const note = (...args) => notes.push(args)
    const last = previous?.checks?.find(item => !item.source && item.id === id)
    const [sources, probed] = await Promise.all([
      publicSources(id, mcp, last, download, note),
      retry(() => probe({ id, mcp }), retryDelayMs).then(
        step => ({ ok: true, step }),
        error => ({ ok: false, error }),
      ),
    ])
    const check = { id, ...sources }
    let unavailable
    if (probed.ok) {
      check.step = probed.step
      note(id, "MCP", check.step)
    } else {
      const gone = probed.error instanceof McpFetchError && [404, 410].includes(probed.error.status)
      if (gone || previous?.unavailable.includes(id)) unavailable = id
      note(id, "MCP", gone ? "Endpoint retired" : "Could not verify access", true)
    }
    return { check, unavailable, notes }
  }, { concurrency: 10 }).toArray()
  for (const { check, unavailable, notes } of pinnedResults) {
    for (const args of notes) report(...args)
    if (unavailable) updates.unavailable.push(unavailable)
    if (check) updates.checks.push(check)
  }

  const discovered = await publicChecks(updates, endpoints, publishers, { download, documentation, probe, report })
  updates.checks.push(...discovered)
  for (const source of ["Claude", "MCP Registry", "Provider docs"]) {
    const current = discovered.filter(check => check.source === source)
    const prior = previous?.checks?.filter(check => check.source === source && check.step).length ?? 0
    if (!current.length && !prior) continue
    const responses = current.filter(check => check.step).length
    report("directory", source === "Claude" ? "Claude MCP" : source, responses + " of " + current.length + " confirmed (previously " + prior + ")", !responses || responses < prior / 2)
  }

  const chatReports = await Promise.all(Object.entries(pluginSetup(["gmail"]).links).map(async ([provider, link]) => {
    const notes = []
    await checkChat("chat", provider, link, download, (...args) => notes.push(args), retryDelayMs)
    return notes
  }))
  for (const notes of chatReports) {
    for (const args of notes) report(...args)
  }
  const install = pluginSetup(["notion"]).links.ChatGPT
  const reachable = await checkChat("notion", "ChatGPT install", install, download, report, retryDelayMs)
  updates.notionInstall = reachable ?? previous?.notionInstall ?? true
  try {
    const docs = await retry(() => download("https://www.notion.com/help/notion-mcp"), retryDelayMs)
    const url = "https://chatgpt.com/plugins/" + getPlugin("notion").chatgpt + "?install=&amp;prompt="
    updates.notionInstall &&= docs.includes(url)
    report("notion", "ChatGPT", updates.notionInstall ? "Install link in provider documentation" : "Install link changed", !updates.notionInstall)
  } catch {
    updates.notionInstall &&= previous?.notionInstall ?? false
    report("notion", "ChatGPT", "Provider documentation unavailable", true)
  }
  return parse(catalogFeed, updates)
}

// Keep page text, names and URLs out of the workflow output and agent prompt.
export function unresolvedApps(feed) {
  const resolved = new Set(publicCatalog([], feed)
    .filter(app => app.mcpCheck)
    .map(app => app.chatgpt))
  return (feed.openai ?? []).filter(app => !resolved.has(app.pluginId)).map(app => app.id).sort()
}
