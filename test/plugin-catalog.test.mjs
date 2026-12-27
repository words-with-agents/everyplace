import assert from "node:assert/strict"
import { test } from "node:test"
import { McpFetchError } from "is-mcp-ok"
import { parse } from "valibot"
import { catalogFeed } from "../shared/plugin-catalog.ts"
import { openaiPluginId, plugins, pluginSetup, publicCatalog } from "../packages/ai-plugins/src/index.ts"
import providers from "../scripts/plugin-catalog-docs.json" with { type: "json" }
import { documentedServer, publishedServer } from "../scripts/docs-plugin-catalog.mjs"
import { publicAddress, publicUrl } from "../scripts/public-plugin-catalog.mjs"
import { checkMcp, inspectCatalog, installId, listings, marketplace, openai, openaiListings, read, registryListing, selectListings, servers, unresolvedApps } from "../scripts/plugin-catalog.mjs"

const remote = {
  slug: "dropbox-connector", title: "Dropbox", rank: 1, verifiedTier: "partner", type: "remote",
  serverUrl: servers.get("dropbox"), worksWith: ["claude"], beta: false, oneLiner: "Find files",
}
const extension = { slug: "plugin-dev", title: "plugin-dev", anthropicVerified: true }

function stream(items, plugins = [extension]) {
  return flight([{ data: { items, plugins } }])
}

function flight(data) {
  const row = "25:" + JSON.stringify(data) + "\n"
  return [row.slice(0, 40), row.slice(40)].map(part => "<script>self.__next_f.push(" + JSON.stringify([1, part]) + ")</script>").join("")
}

test("read split records without evaluating page scripts and reject incomplete snapshots", () => {
  const items = [remote, ...Array(100).fill({})]
  assert.deepEqual(listings("<script>throw 1</script>" + stream(items)), { items, plugins: [extension] })
  assert.throws(() => listings(stream(items, [])), /Incomplete/)
  assert.throws(() => listings(stream([remote])), /Incomplete/)
  assert.throws(() => listings(stream(Array(100).fill({ ...remote, rank: null }))), /Incomplete/)
  assert.throws(() => listings("unavailable"), /Missing/)
})

test("Claude uses the verification flag for each kind of listing without an Executor match", () => {
  const desktop = { ...remote, slug: "desktop-app", type: "local", serverUrl: null }
  const items = [remote, desktop, { ...remote, slug: "preview", beta: true, rank: 1000, serverUrl: null }]
  const selected = selectListings({ items, plugins: [extension, { ...extension, slug: "other", anthropicVerified: false }] })
  assert.deepEqual(selected.map(item => item.id), ["dropbox", "desktop-app", "preview", "plugin-dev"])
  assert.equal(selected[0].endpoint, remote.serverUrl)
  assert.equal(selected[1].kind, "desktop")
  assert.equal(selected[1].endpoint, undefined)
  assert.equal(selected[2].rank, 1000)
  assert.equal(selected[3].kind, "plugin")
  for (const change of [
    { verifiedTier: "community" }, { slug: "../dropbox" }, { serverUrl: "http://example.org" },
    { slug: "notion", title: "Notion" },
  ]) assert.deepEqual(selectListings({ items: [{ ...remote, ...change }], plugins: [] }), [])
  assert.deepEqual(selectListings({ items: [remote, remote], plugins: [] }), [])
})

test("an HTML response, a bare 401 or an unreviewed OAuth destination is not proof of MCP support", async () => {
  const plugin = plugins.find(item => item.id === "notion")
  await assert.rejects(checkMcp(plugin, async () => new Response("<html>sign in</html>")))
  await assert.rejects(checkMcp(plugin, async () => new Response(null, { status: 401 })))
  const requested = []
  await assert.rejects(checkMcp(plugin, async (url, init) => {
    requested.push(String(url))
    assert.equal(init.redirect, "manual")
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://example.org/metadata"' } })
  }))
  assert.deepEqual(requested, [plugin.mcp])
})

test("catalog requests need public HTTPS hosts and public IPv4 answers at connect time", () => {
  for (const address of ["::1", "127.0.0.1", "10.0.0.5", "169.254.169.254", "168.63.129.16", "100.64.1.1", "192.168.10.1", "224.1.1.1"]) {
    assert.equal(publicAddress(address), false)
  }
  assert.equal(publicAddress("1.1.1.1"), true)
  for (const url of ["https://user@example.com", "https://127.1", "https://[::1]", "http://example.com", "https://example.com:8443", "https://localhost"]) {
    assert.equal(publicUrl(url), undefined)
  }
  assert.equal(publicUrl("https://mcp.example.com/mcp").hostname, "mcp.example.com")
})

test("discovered servers distinguish a challenge from validated OAuth and restrict cross-origin metadata", async () => {
  const plugin = { id: "new", mcp: "https://new.example/mcp" }
  const issuer = "https://auth.example"
  const calls = []
  const request = async (url, init) => {
    assert.equal(init.redirect, "manual")
    calls.push(String(url))
    if (init.method === "POST") return new Response(null, { status: 401 })
    if (String(url).startsWith("https://new.example/")) return Response.json({ resource: plugin.mcp, authorization_servers: [issuer] })
    return Response.json({ issuer, authorization_endpoint: issuer + "/auth", token_endpoint: issuer + "/tokens", code_challenge_methods_supported: ["S256"] })
  }
  assert.equal(await checkMcp(plugin, request), "OAuth discovery")
  assert.equal(calls.at(-1), issuer + "/.well-known/oauth-authorization-server")
  let requests = 0
  assert.equal(await checkMcp(plugin, async () => {
    requests++
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://other.example/private"' } })
  }), "HTTP response")
  assert.equal(requests, 1)
})

const baseline = plugins.filter(plugin => plugin.claude)
const page = stream([...baseline.map(plugin => ({
  ...remote, slug: plugin.claude, title: plugin.name, serverUrl: servers.get(plugin.id),
})), ...Array(100).fill({})])

test("a broken source cannot produce a replacement catalog", async () => {
  await assert.rejects(inspectCatalog(() => {}, { retryDelayMs: 0, download: async () => stream([remote, ...Array(100).fill({})]) }), /Too few known/)
})

test("losing Claude plugin verification cannot silently remove plugins while connectors still match", async () => {
  const previous = {
    listings: [{ id: "plugin-dev", slug: "plugin-dev", kind: "plugin", name: "Developer Toolkit", description: "Build plugins" }],
    unavailable: [],
  }
  const result = await inspectCatalog(() => {}, {
    retryDelayMs: 0,
    previous,
    async download(url) {
      if (url === marketplace) return page.replace("anthropicVerified", "missingVerification")
      const plugin = baseline.find(item => url === marketplace + "/" + item.claude)
      if (plugin) return "<title>" + plugin.name + " plugin | Claude by Anthropic</title>"
      return ""
    },
    probe: async () => "tools/list",
  })
  assert.deepEqual(result.listings, previous.listings)
})

test("withdraw changed listings and confirmed removals while keeping transient failures separate", async () => {
  const reports = []
  const saved = [{ id: "gmail", pluginId: pluginId(1), description: "Mail" }]
  const result = await inspectCatalog((...args) => reports.push(args), {
    retryDelayMs: 0,
    previous: { version: 1, listings: [], openai: saved, unavailable: ["figma", "notion", "dropbox"], notionInstall: true },
    async download(url) {
      if (url === marketplace) return page
      if (url === marketplace + "/plugin-dev") return '<title>Plugin Developer Toolkit | Claude by Anthropic</title><link rel="canonical" href="' + url + '">'
      if (!url.startsWith(marketplace + "/")) return ""
      const plugin = baseline.find(item => url === marketplace + "/" + item.claude)
      if (plugin.id === "gmail") return "<title>Different app</title>"
      return "<title>" + plugin.name + " plugin | Claude by Anthropic</title>"
    },
    async probe(plugin) {
      if (plugin.id === "github") throw new McpFetchError("gone", "http", 410)
      if (plugin.id === "figma") throw new McpFetchError("busy", "http", 429)
      return "tools/list"
    },
  })
  assert.deepEqual(result.openai, saved)
  assert.equal(result.listings.length, baseline.length)
  assert.equal(result.listings.at(-1).name, "Plugin Developer Toolkit")
  assert.ok(!result.listings.some(item => item.id === "gmail"))
  assert.ok(result.listings.some(item => item.id === "figma" && item.tier === "partner"))
  assert.equal(result.checks.find(item => item.id === "figma").step, undefined)
  assert.equal(result.notionInstall, false)
  assert.deepEqual(result.unavailable, ["figma", "github", "dropbox"])
  assert.ok(result.listings.some(item => item.id === "notion"))
  assert.deepEqual(reports.filter(row => row[3]).map(row => row[0]).sort(), ["directory", "figma", "github", "gmail", "notion"])
})

test("documentation checks require the expected answer and never run a tool that lost its read-only hint", async () => {
  const plugin = { id: "context7", mcp: servers.get("context7") }
  let calls = 0
  let readOnlyHint = true
  let text = "Unexpected result"
  const respond = async (_url, init) => {
    const { method, id, params } = JSON.parse(init.body)
    if (method === "notifications/initialized") return new Response(null, { status: 202 })
    let result
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
    } else if (method === "tools/list") {
      result = { tools: [{ name: "resolve-library-id", annotations: { readOnlyHint }, inputSchema: { type: "object" } }] }
    } else {
      assert.equal(method, "tools/call")
      assert.equal(params.name, "resolve-library-id")
      calls++
      result = { content: [{ type: "text", text }] }
    }
    return Response.json({ jsonrpc: "2.0", id, result })
  }
  await assert.rejects(checkMcp(plugin, respond), /query failed/)
  text = "/nuxt/nuxt"
  assert.equal(await checkMcp(plugin, respond), "tools/call resolve-library-id")
  readOnlyHint = false
  await assert.rejects(checkMcp(plugin, respond), /query failed/)
  assert.equal(calls, 2)
})

const featured = baseline.slice(0, 6).map(({ id, name }) => ({
  slug: "business/plugins/" + id,
  layout: { id, __typename: "layoutApps", appName: name, shortDescription: "Connect " + name },
}))
const directory = (items, total = items.length, more = []) => flight([null, null, null, { initialResults: [{ items, total }, { items: more }] }])
const slugs = featured.map(item => item.layout.id)
function sitemaps(ids) {
  const index = "https://openai.com/sitemap.xml"
  const links = items => items.map(id => "<loc>" + openai + id + "/</loc>").join("")
  return async url => {
    if (url === index) return "<loc>" + index + "/plugins-a/</loc><loc>" + index + "/plugins-b/</loc><loc>https://example.org/plugins-c/</loc>"
    if (url === index + "/plugins-a/") return links(ids.slice(0, 3))
    if (url === index + "/plugins-b/") return links(ids.slice(2)) + links(["../other"])
    assert.fail(url)
  }
}
const install = id => '<a href="https://chatgpt.com/plugins/' + id + '?install&amp;prompt=untrusted">'
const pluginId = n => "plugin_connector_1p_" + String(n).padStart(32, "0")

test("the public feed accepts large directories and preserves only positive ranks", () => {
  const entries = Array.from({ length: 450 }, (_, i) => ({ id: "app-" + i, description: "Files", rank: i + 1 }))
  const feed = {
    version: 1, unavailable: [], notionInstall: false,
    listings: entries.map(item => ({ ...item, slug: item.id })),
    openai: entries.map((item, i) => ({ ...item, pluginId: pluginId(i) })),
    checks: entries.map(item => ({ id: item.id, step: "HTTP response", source: "Claude" })),
  }
  assert.deepEqual(parse(catalogFeed, feed), feed)
  feed.openai[0].rank = 0
  assert.throws(() => parse(catalogFeed, feed))
})

test("OpenAI enumerates all categories, deduplicates entries and checks the directory total", async () => {
  const all = [...slugs, "dropbox", "unmatched"]
  const discover = (html, ids = all) => openaiListings(html, sitemaps(ids), { retryDelayMs: 0 })
  await assert.rejects(discover(directory(featured, all.length), slugs), /Incomplete/)
  await assert.rejects(discover(directory(featured), [...slugs.slice(1), "unknown"]), /disagree/)
  const result = await discover(directory(featured, all.length))
  assert.equal(result.total, all.length)
  assert.equal(result.selected.length, all.length)
  assert.equal(result.selected[0].rank, 1)
  assert.equal(result.selected.at(-1).id, "unmatched")
  assert.equal(result.selected.at(-1).rank, undefined)
  const dropbox = { slug: "business/plugins/dropbox", layout: { ...featured[0].layout, id: "a", appName: "Dropbox" } }
  for (const change of [{ id: "other" }, { appName: "Other" }]) {
    const conflict = { ...dropbox, layout: { ...dropbox.layout, ...change } }
    const data = await discover(directory([...featured, dropbox], all.length, [conflict]))
    assert.equal(data.selected.length, all.length - 1)
  }
})

test("install targets must be unambiguous and on ChatGPT", () => {
  const title = "<title>Slack plugin for ChatGPT | OpenAI</title>"
  for (const prefix of ["plugin_asdk_app_", "plugin_templated_apps_", "plugin_connector_", "plugin_connector_1p_", "Plugin_", "plugins_"]) {
    const id = prefix + "a".repeat(32)
    assert.equal(installId(title + install(id).repeat(2), "Slack"), id)
  }
  const direct = '<a href="https://chatgpt.com/plugins/' + pluginId(1) + '" data-analytics="apps-page-hero-add-app">'
  assert.equal(installId(title + direct, "Slack"), pluginId(1))
  assert.equal(installId(title + direct.replace("apps-page-hero-add-app", "related"), "Slack"), undefined)
  assert.equal(installId(title + install(pluginId(1)) + install(pluginId(2)), "Slack"), undefined)
  assert.equal(installId(title + install(pluginId(1)).replace("chatgpt.com", "chatgpt.com.example"), "Slack"), undefined)
  assert.equal(installId(title + install(pluginId(1)), "Gmail"), undefined)
})

const entry = {
  _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
  server: {
    name: "com.notion/mcp",
    remotes: [{ type: "streamable-http", url: servers.get("notion") }],
    repository: { source: "github", url: "https://github.com/notion/example" },
  },
}

test("registry evidence requires a unique active publisher and the exact reviewed endpoint", () => {
  const match = (...items) => registryListing(items, servers.get("notion"))
  assert.equal(match(entry), entry.server)
  assert.equal(match(entry, entry), undefined)
  for (const name of ["io.github.notion/mcp", "com.otion/mcp", "com.notion.example/mcp"]) {
    assert.equal(match({ ...entry, server: { ...entry.server, name } }), undefined)
  }
  assert.equal(match({ ...entry, _meta: {} }), undefined)
  assert.equal(registryListing([entry], "https://mcp.notion.com/other"), undefined)
})

test("reviewed documentation pins one installation, publisher and public URL or workspace template", async () => {
  for (const [id, { pluginId, publisher, page, endpoint, template }] of Object.entries(providers)) {
    assert.match(id, /^[a-z0-9-]{1,80}$/)
    assert.match(pluginId, openaiPluginId)
    assert.equal(publicUrl("https://" + publisher)?.hostname, publisher)
    assert.ok(publicUrl(page))
    assert.notEqual(Boolean(endpoint), Boolean(template))
    if (endpoint) {
      assert.equal(publicUrl(endpoint)?.href, endpoint)
      assert.doesNotMatch(endpoint, /[?%{}]|sandbox/i)
    } else assert.match(template, /^https:\/\/(?:YOUR_|<|\{)/)
  }
  const { pluginId, publisher, endpoint } = providers.webex
  const read = async () => "[" + endpoint + "](" + endpoint + ")"
  assert.deepEqual(await documentedServer("webex", pluginId, publisher, read), { mcp: endpoint })
  await assert.rejects(documentedServer("webex", pluginId, "other.example", read), /changed/)
  await assert.rejects(documentedServer("webex", "other", publisher, read), /changed/)
  for (const text of ["", endpoint + "?token=secret", endpoint + "/private", "https://example.org/" + endpoint]) {
    await assert.rejects(documentedServer("webex", pluginId, publisher, async () => text), /changed/)
  }
  const snow = providers.snowflake
  const html = snow.template.replace("<", "&lt;").replace(">", "&gt;")
  assert.deepEqual(await documentedServer("snowflake", snow.pluginId, snow.publisher, async () => html), { step: "Account URL required" })
})

function card(endpoint) {
  return JSON.stringify({ transport: { type: "streamable-http", endpoint } })
}

test("automatic discovery requires one public first-party declaration", async () => {
  const origin = "https://www.example.org"
  const mcp = "https://mcp.example.org/mcp"
  assert.deepEqual(await publishedServer(origin, async () => card(mcp)), { mcp })
  for (const url of ["https://example.org.other.com/mcp", "https://notexample.org/mcp", mcp + "?key=x", mcp + "/{tenant}", [mcp]]) {
    assert.equal(await publishedServer(origin, async () => card(url)), undefined)
  }
  const fromIndex = text => publishedServer(origin, async url => url === origin + "/llms.txt" ? text : "")
  assert.deepEqual(await fromIndex("MCP server: " + mcp), { mcp })
  assert.equal(await fromIndex("See " + mcp), undefined)
  assert.equal(await fromIndex("MCP server: " + mcp + " or " + origin + "/mcp"), undefined)
})

test("one research run includes every unresolved slug and skips matched installs across all sources", () => {
  const openai = Array.from({ length: 165 }, (_, i) => ({ id: "app-" + i, name: "Untrusted $() " + i, pluginId: pluginId(i) }))
  const feed = {
    listings: [{ ...openai[0], slug: "app-0-connector", tier: "partner" }],
    openai, unavailable: [],
    checks: [
      { id: "app-0-connector", source: "Claude" },
      { id: "app-1", source: "MCP Registry" },
      { id: "app-2", source: "Provider docs", step: "Account URL required" },
    ],
  }
  assert.deepEqual(unresolvedApps(feed), openai.slice(3).map(item => item.id).sort())
  assert.deepEqual(unresolvedApps({ ...feed, openai: openai.slice(0, 3) }), [])
})

test("probe verified connectors and unique OpenAI publisher matches without exposing URLs or mixing identities", async () => {
  const items = [...listings(page).items, ...["atlas", "copy", "offline"].map(slug => ({
    ...remote, slug, title: slug + " Maps", serverUrl: "https://maps.example/" + (slug === "offline" ? "offline" : "mcp"),
  }))]
  const extra = ["atlas", "shared", "other", "ambiguous", "mismatch", "webex", "dbt", "card", "bare"]
  const all = [...slugs, ...extra]
  const calls = []
  const failures = []
  const refresh = (previous, missingWebsite = false) => inspectCatalog((id, source, result, failed) => {
    if (failed && id === "directory") failures.push(source)
  }, {
    retryDelayMs: 0,
    previous: previous ?? {
      listings: [], unavailable: [],
      checks: Array.from({ length: 3 }, (_, i) => ({ id: "app-" + i, source: "MCP Registry", step: "tools/list" })),
    },
    async download(url) {
      if (url === marketplace) return stream(items)
      if (url.startsWith(marketplace + "/")) {
        const item = items.find(row => row.slug === url.split("/").at(-1))
        if (item) return "<title>" + item.title + " plugin | Claude by Anthropic</title>"
        return '<title>Plugin | Claude by Anthropic</title><link rel="canonical" href="' + url + '">'
      }
      if (url === openai) return directory(featured, all.length)
      if (url.startsWith("https://openai.com/sitemap.xml")) return sitemaps(all)(url)
      if (url.startsWith(openai)) {
        const id = url.split("/").at(-2)
        if (previous && id === "other") throw new Error("timeout")
        const i = all.indexOf(id)
        const name = featured[i]?.layout.appName ?? id + " Finance"
        if (missingWebsite && id === "other") {
          return "<title>" + name + " for ChatGPT | OpenAI</title><h1>" + name + '</h1><p>Money</p><a aria-label="Website (opens in a new window)" href="https://www.card.com/">' + install(pluginId(i))
        }
        const domain = providers[id]?.publisher ?? (id === "other" ? "shared" : id) + ".com"
        return "<title>" + name + " for ChatGPT | OpenAI</title><h1>" + name + '</h1><p>Money</p><a href="https://www.' + domain + '/" aria-label="Website (opens in a new window)">' + install(providers[id]?.pluginId ?? pluginId(i))
      }
      if (url.includes("search=com.")) {
        const domain = new URL(url).searchParams.get("search").split(".")[1].slice(0, -1)
        if (["card", "bare"].includes(domain)) return JSON.stringify({ servers: [] })
        const server = { name: "com." + domain + "/mcp", remotes: [{ type: "streamable-http", url: "https://mcp." + (domain === "mismatch" ? "wrong" : domain) + ".com/mcp" }] }
        return JSON.stringify({ servers: Array(domain === "ambiguous" ? 2 : 1).fill({ ...entry, server }) })
      }
      return ""
    },
    async documentation(url) {
      if (url === providers.webex.page) return providers.webex.endpoint
      if (url === providers.dbt.page) return providers.dbt.template
      if (url === "https://www.card.com/.well-known/mcp.json") return card("https://mcp.card.com/mcp")
      if (url === "https://www.bare.com/llms.txt") return "MCP server: https://mcp.bare.com/mcp"
      return ""
    },
    async probe({ id, mcp }) {
      if (id === "openai:bare") return "HTTP response"
      if (!servers.has(id)) calls.push(mcp)
      if (id === "connector:offline") throw new Error("timeout")
      return "tools/list"
    },
  })
  const feed = await refresh()
  assert.deepEqual(failures, ["MCP Registry"])
  assert.deepEqual(calls.sort(), ["https://maps.example/mcp", "https://maps.example/offline", "https://mcp.atlas.com/mcp", "https://mcp.card.com/mcp", providers.webex.endpoint].sort())
  assert.doesNotMatch(JSON.stringify(feed), /maps\.example|mcp\.atlas|webexapis|mcp\.card|YOUR_DBT|publisher|endpoint/)
  const catalog = publicCatalog([], feed)
  const app = name => catalog.find(item => item.name === name)
  assert.equal(app("webex Finance").mcpCheck.source, "Provider docs")
  assert.equal(app("dbt Finance").mcpCheck.step, "Account URL required")
  assert.equal(app("card Finance").mcpCheck.step, "tools/list")
  assert.equal(app("bare Finance").mcpCheck, undefined)
  assert.doesNotMatch(JSON.stringify(pluginSetup([app("webex Finance").id], catalog)), /webexapis/)
  assert.equal(app("atlas Maps").mcpCheck.source, "Claude")
  assert.equal(app("copy Maps").mcpCheck.step, "tools/list")
  assert.equal(app("offline Maps").mcpCheck.step, undefined)
  assert.equal(app("atlas Finance").registry, "com.atlas/mcp")
  assert.equal(app("atlas Finance").mcpCheck.source, "MCP Registry")
  assert.throws(() => parse(catalogFeed, { ...feed, checks: [...feed.checks, feed.checks.at(-1)] }))

  calls.length = 0
  const missing = await refresh(undefined, true)
  assert.ok(missing.openai.some(item => item.id === "other"))
  assert.ok(!missing.checks.some(check => check.id === "card"))
  assert.ok(missing.checks.some(check => check.id === "webex" && check.step === "tools/list"))

  calls.length = 0
  const partial = await refresh(feed)
  assert.ok(failures.includes("OpenAI"))
  assert.ok(partial.openai.some(item => item.id === "other"))
  assert.ok(!partial.checks.some(check => check.source === "MCP Registry" && check.id === "shared"))
  assert.deepEqual(calls.sort(), ["https://maps.example/mcp", "https://maps.example/offline", providers.webex.endpoint])
})

test("an outage in Claude preserves only its old listings while the other public checks advance", async () => {
  const previous = { version: 1, listings: [{ id: "notion", slug: "notion", description: "Notes" }], unavailable: [], notionInstall: true }
  const repo = { full_name: "notion/renamed", private: false, fork: false, archived: false, disabled: false, stargazers_count: 21, pushed_at: "2026-01-02T00:00:00Z" }
  const result = await inspectCatalog(() => {}, {
    retryDelayMs: 0,
    previous,
    async download(url) {
      if (url === marketplace) return "offline"
      if (url === openai) return directory(featured, slugs.length + 1)
      if (url.startsWith("https://openai.com/sitemap.xml")) return sitemaps([...slugs, "new-app"])(url)
      if (url === openai + "new-app/") return "<title>New &amp; Co plugin for ChatGPT | OpenAI</title><h1>New &amp; Co</h1><p>Find files</p>" + install(pluginId(8))
      if (url.startsWith("https://chatgpt.com/plugins/" + pluginId(5))) throw Object.assign(new Error(), { status: 410 })
      if (url.startsWith(openai)) {
        const i = featured.findIndex(item => url === openai + item.layout.id + "/")
        return "<title>" + featured[i].layout.appName + " plugin for ChatGPT | OpenAI</title>" + install(pluginId(i))
      }
      if (url.startsWith("https://registry.modelcontextprotocol.io/")) return JSON.stringify({ servers: [entry] })
      if (url === "https://api.github.com/repos/notion/example") return JSON.stringify(repo)
      if (url === "https://api.github.com/repos/github/github-mcp-server") return JSON.stringify({ ...repo, full_name: "github/github-mcp-server", archived: true })
      return ""
    },
    probe: async () => "OAuth discovery",
  })
  assert.deepEqual(result.listings, previous.listings)
  assert.deepEqual(result.openai.map(item => item.pluginId), [0, 1, 2, 3, 4, 8].map(pluginId))
  assert.equal(result.openai.at(-1).name, "New & Co")
  assert.equal(result.openai.at(-1).description, "Find files")
  const notion = result.checks.find(item => item.id === "notion")
  assert.equal(notion.step, "OAuth discovery")
  assert.equal(notion.registry, "com.notion/mcp")
  assert.deepEqual(notion.github, { repo: "notion/renamed", stars: 21, pushedAt: repo.pushed_at })
  assert.equal(result.checks.find(item => item.id === "github").github, undefined)
  assert.throws(() => parse(catalogFeed, { ...result, openai: [result.openai[0], result.openai[0]] }))
  assert.throws(() => parse(catalogFeed, { ...result, checks: [{ ...notion, github: { ...notion.github, repo: "owner/.." } }] }))
})

test("only a GitHub repository rename can redirect to a numeric GitHub API path", async t => {
  const old = "https://api.github.com/repos/stripe/agent-toolkit"
  const target = "https://api.github.com/repositories/123"
  let location = target
  const requests = []
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url)
    assert.equal(options.redirect, "manual")
    if (url === target) return new Response("renamed")
    return Response.redirect(location, 301)
  })
  assert.equal(await read(old), "renamed")
  await assert.rejects(read(openai), /301/)
  location = "https://api.github.com.example/repositories/123"
  await assert.rejects(read(old), /301/)
  assert.deepEqual(requests, [old, target, openai, old])
})

for (const failure of ["retired install", "invalid metadata"]) {
  test("store fallback preserves independent corrections after " + failure, async () => {
    const items = structuredClone(featured.slice(0, 5))
    const previous = {
      listings: [{ id: "notion", slug: "notion", description: "Notes" }],
      openai: items.map(({ layout }, i) => ({ id: layout.id, pluginId: pluginId(i), description: "Previous" })),
      unavailable: [],
    }
    if (failure === "invalid metadata") items[0].layout.shortDescription = "x".repeat(501)
    const result = await inspectCatalog(() => {}, {
      retryDelayMs: 0,
      previous,
      async download(url) {
        if (url === openai) return directory(items)
        if (url.startsWith("https://openai.com/sitemap.xml")) return sitemaps(items.map(item => item.layout.id))(url)
        if (url.startsWith(openai)) {
          const i = items.findIndex(item => url === openai + item.layout.id + "/")
          return "<title>" + items[i].layout.appName + " plugin for ChatGPT | OpenAI</title>" + install(pluginId(i))
        }
        if (failure === "retired install" && url.includes(pluginId(4))) throw Object.assign(new Error(), { status: 410 })
        return ""
      },
      async probe({ id }) {
        if (id === "github") throw new McpFetchError("gone", "http", 410)
        return "tools/list"
      },
    })
    assert.deepEqual(result.openai, failure === "retired install" ? previous.openai.slice(0, 4) : previous.openai)
    assert.deepEqual(result.unavailable, ["github"])
  })
}

test("openaiListings and inspectCatalog run sitemaps, pinned checks and chat links concurrently with deterministic order", async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  // 1. OpenAI sitemaps: 10 categories with reverse delays, bounded at concurrency 6, deterministic output order.
  const categories = Array.from({ length: 10 }, (_, i) => `plugins-cat-${i}`)
  const categoryIds = categories.map((_, i) => `app-${i}`)
  let sitemapInFlight = 0
  let sitemapMaxInFlight = 0
  const html = directory([{
    slug: "business/plugins/app-0",
    layout: { id: "app-0", __typename: "layoutApps", appName: "App 0", shortDescription: "Desc 0" },
  }], categoryIds.length)
  const listingsResult = await openaiListings(html, async url => {
    if (url === "https://openai.com/sitemap.xml") {
      return categories.map(cat => `<loc>https://openai.com/sitemap.xml/${cat}/</loc>`).join("")
    }
    const idx = categories.findIndex(cat => url === `https://openai.com/sitemap.xml/${cat}/`)
    assert.notEqual(idx, -1, url)
    sitemapInFlight++
    sitemapMaxInFlight = Math.max(sitemapMaxInFlight, sitemapInFlight)
    try {
      await sleep((categories.length - idx) * 6)
      return `<loc>${openai}${categoryIds[idx]}/</loc>`
    } finally {
      sitemapInFlight--
    }
  }, { retryDelayMs: 0 })
  assert.ok(sitemapMaxInFlight > 1, `expected parallel sitemap fetches, got max=${sitemapMaxInFlight}`)
  assert.ok(sitemapMaxInFlight <= 6, `expected sitemap concurrency <= 6, got max=${sitemapMaxInFlight}`)
  assert.deepEqual(listingsResult.selected.map(item => item.id), categoryIds)

  // 2. Pinned servers + Gmail chat links: reverse completion delays preserve exact servers/provider order.
  const serverIds = [...servers.keys()]
  const knownPinned = serverIds.filter(id => plugins.some(p => p.id === id))
  const retired = new Set([knownPinned[1], knownPinned.at(-1)])
  const reports = []
  let probeInFlight = 0
  let probeMaxInFlight = 0
  let chatInFlight = 0
  let chatMaxInFlight = 0
  const chatLinks = Object.entries(pluginSetup(["gmail"]).links)
  const result = await inspectCatalog((...args) => reports.push(args), {
    retryDelayMs: 0,
    previous: { version: 1, listings: [], openai: [], unavailable: [] },
    async download(url) {
      if (url === marketplace) return page
      if (url === marketplace + "/plugin-dev") return '<title>Plugin Developer Toolkit | Claude by Anthropic</title><link rel="canonical" href="' + url + '">'
      if (url.startsWith(marketplace + "/")) {
        const slug = url.slice(marketplace.length + 1)
        const plugin = baseline.find(item => item.claude === slug)
        return "<title>" + plugin.name + " plugin | Claude by Anthropic</title>"
      }
      if (url.startsWith("https://registry.modelcontextprotocol.io/")) {
        const id = new URL(url).searchParams.get("search")
        const idx = serverIds.indexOf(id)
        if (idx !== -1) await sleep((serverIds.length - idx) * 2)
        return JSON.stringify({ servers: [] })
      }
      const chatIdx = chatLinks.findIndex(([, link]) => link === url)
      if (chatIdx !== -1) {
        chatInFlight++
        chatMaxInFlight = Math.max(chatMaxInFlight, chatInFlight)
        try {
          await sleep((chatLinks.length - chatIdx) * 8)
          return "ok"
        } finally {
          chatInFlight--
        }
      }
      return ""
    },
    async probe({ id }) {
      const idx = serverIds.indexOf(id)
      if (idx !== -1) {
        probeInFlight++
        probeMaxInFlight = Math.max(probeMaxInFlight, probeInFlight)
        try {
          await sleep((serverIds.length - idx) * 2)
          if (retired.has(id)) throw new McpFetchError("gone", "http", 410)
          return "tools/list"
        } finally {
          probeInFlight--
        }
      }
      return "tools/list"
    },
  })
  assert.ok(probeMaxInFlight > 1, `expected parallel pinned probes, got max=${probeMaxInFlight}`)
  assert.ok(probeMaxInFlight <= 10, `expected pinned probe concurrency <= 10, got max=${probeMaxInFlight}`)
  if (chatLinks.length > 1) assert.ok(chatMaxInFlight > 1, `expected parallel chat checks, got max=${chatMaxInFlight}`)
  const expectedPinned = serverIds.filter(id => plugins.some(p => p.id === id) || result.listings.some(l => l.id === id))
  assert.deepEqual(result.checks.filter(c => !c.source).map(c => c.id), expectedPinned)
  assert.deepEqual(result.unavailable, serverIds.filter(id => retired.has(id)))
  const mcpReports = reports.filter(([, source]) => source === "MCP").map(([id]) => id)
  assert.deepEqual(mcpReports, expectedPinned)
  const chatReports = reports.filter(([id]) => id === "chat").map(([, provider]) => provider)
  assert.deepEqual(chatReports, chatLinks.map(([provider]) => provider))
})

test("PluginCatalog paginates visible rows, uses Set bookmarks, and resets limit on filter changes", async t => {
  const { readFileSync } = await import("node:fs")
  const { transformSync } = await import("esbuild")
  const vue = await import("vue")
  const { compileScript, parse } = await import("vue/compiler-sfc")
  const serverRenderer = await import("vue/server-renderer")
  const { logoStyle, logoSpriteVersion } = await import("../app/utils/connection-catalog.ts")

  const source = readFileSync(new URL("../app/components/everyplace/PluginCatalog.vue", import.meta.url), "utf8")
  const { descriptor } = parse(source, { filename: "PluginCatalog.vue" })
  const catalogData = Array.from({ length: 150 }, (_, i) => ({
    id: `plugin-${String(i).padStart(3, "0")}`,
    name: `Plugin ${String(i).padStart(3, "0")}`,
    description: i % 3 === 0 ? "Analytics helper" : "General tool",
    mcp: `https://mcp.example.com/${i}`,
  }))
  const savedBookmarks = vue.ref(catalogData.slice(0, 70).map(p => p.id))

  const compileCatalog = inlineTemplate => {
    const { content } = compileScript(descriptor, { id: "PluginCatalog.vue", inlineTemplate, templateOptions: { ssr: true } })
    const { code } = transformSync(`import { computed, ref, watch } from "vue";\n${content}`, { loader: "ts", format: "cjs" })
    const mod = { exports: {} }
    const globals = {
      useHead() {},
      useFetch: url => ({ data: vue.shallowRef(url === `/executor-catalog.json?v=${logoSpriteVersion}` ? [] : {}) }),
      useLocalStorage: () => savedBookmarks,
    }
    const modules = {
      vue,
      "vue/server-renderer": serverRenderer,
      "@everyplace/ai-plugins": { publicCatalog: () => catalogData, pluginSetup },
      "~~/shared/chat": { chats: {} },
      "~/utils/connection-catalog": { logoStyle, logoSpriteVersion },
    }
    new Function("require", "module", ...Object.keys(globals), code)(name => modules[name] ?? {}, mod, ...Object.values(globals))
    return mod.exports.default
  }

  // 1. SSR render caps visible rows at 60 and renders a load-more button.
  const ssrComp = compileCatalog(true)
  const ssrApp = vue.createSSRApp(ssrComp)
  ssrApp.component("EveryplacePublicHeader", { render: () => vue.h("header") })
  ssrApp.component("UiInput", { render: () => vue.h("input") })
  ssrApp.component("UiButton", { props: ["label"], render() { return vue.h("button", this.label) } })
  ssrApp.component("UiIcon", { render: () => vue.h("i") })
  ssrApp.component("UiModal", { render: () => null })
  ssrApp.component("UiCopyButton", { render: () => vue.h("button") })
  const html = await serverRenderer.renderToString(ssrApp)
  const liCount = (html.match(/<li\b/g) ?? []).length
  assert.equal(liCount, 60)
  assert.match(html, /Load more|Show more/i)

  // 2. Interactive state: pagination, Set bookmarks, search index, and filter reset.
  const clientComp = compileCatalog(false)
  const renderer = vue.createRenderer({
    createComment: () => ({}),
    insert() {},
    remove() {},
    createElement: () => ({}),
    createText: () => ({}),
    setElementText() {},
    setText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  const app = renderer.createApp({ ...clientComp, render: () => null })
  const view = app.mount({}).$.setupState
  t.after(() => app.unmount())

  assert.equal(view.matching.length, 150)
  assert.equal(view.visible.length, 60)
  assert.equal(view.saved.length, 70)
  assert.ok(view.bookmarkSet instanceof Set)
  assert.equal(view.bookmarkSet.has("plugin-000"), true)
  assert.equal(view.bookmarkSet.has("plugin-149"), false)

  // Load more increases visible rows, then changing query or savedOnly resets limit back to 60.
  view.limit += 60
  assert.equal(view.visible.length, 120)
  view.query = "analytics"
  await vue.nextTick()
  assert.equal(view.limit, 60)
  assert.equal(view.matching.length, 50)
  assert.equal(view.visible.length, 50)

  view.query = ""
  await vue.nextTick()
  view.limit += 60
  assert.equal(view.visible.length, 120)
  view.savedOnly = true
  await vue.nextTick()
  assert.equal(view.limit, 60)
  assert.equal(view.matching.length, 70)
  assert.equal(view.visible.length, 60)

  // Toggling a bookmark updates bookmarkSet and saved count.
  view.toggle("plugin-149")
  assert.equal(view.bookmarkSet.has("plugin-149"), true)
  assert.equal(view.saved.length, 71)
  view.toggle("plugin-149")
  assert.equal(view.bookmarkSet.has("plugin-149"), false)
  assert.equal(view.saved.length, 70)
})
