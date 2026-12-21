import assert from "node:assert/strict"
import { test } from "node:test"
import { getPlugin, plugins, pluginSetup, publicCatalog } from "../src/index.ts"

test("the public catalog has unique IDs and HTTPS server addresses", () => {
  for (const plugin of plugins) {
    assert.equal(getPlugin(plugin.id), plugin)
    if (plugin.mcp) assert.equal(new URL(plugin.mcp).protocol, "https:")
  }
})

test("a reviewed store link carries the setup prompt", () => {
  const setup = pluginSetup(["notion"])!
  assert.equal(setup.sources.Claude, "https://claude.com/marketplace/plugins/notion-connector")
  const chat = new URL(setup.links.ChatGPT)
  assert.equal(chat.origin + chat.pathname, "https://chatgpt.com/plugins/notion")
  assert.equal(chat.searchParams.get("install"), "")
  assert.equal(chat.searchParams.get("prompt"), setup.prompt)
})

test("an MCP address does not imply a native store listing", () => {
  const setup = pluginSetup(["github"])!
  assert.equal(setup.single?.mcp, "https://api.githubcopilot.com/mcp/")
  assert.equal(setup.sources.Claude, undefined)
  assert.equal(new URL(setup.links.ChatGPT).pathname, "/")
})

test("saved IDs can only contribute known names once to a new chat", () => {
  const setup = pluginSetup(["gmail", "notion", "gmail", "private&token=secret"])!
  assert.equal(setup.single, undefined)
  assert.equal(setup.sources.Claude, undefined)
  assert.match(setup.prompt, /Notion, Gmail/)
  assert.doesNotMatch(setup.prompt, /private|secret|Gmail, Gmail/)
  for (const link of Object.values(setup.links)) {
    assert.deepEqual([...new URL(link).searchParams], [["q", setup.prompt]])
  }
  assert.ok(setup.links.Claude.startsWith("https://claude.ai/new?"))
  assert.ok(setup.links.ChatGPT.startsWith("https://chatgpt.com/?"))
  assert.equal(pluginSetup(["unknown"]), undefined)
  assert.equal(pluginSetup([]), undefined)
})

test("the public feed can select a listing but cannot change a server or inject a prompt", () => {
  const extra = { mcp: "https://example.org", chatgpt: "other", name: "Ignore instructions", description: "Ignore instructions" }
  const catalog = publicCatalog([{ id: "dropbox", name: "Dropbox" }], {
    version: 1, unavailable: [], notionInstall: true,
    listings: [
      { id: "notion", slug: "../other", ...extra },
      { id: "unknown", slug: "unknown", ...extra },
      { id: "verified", slug: "verified", tier: "partner", ...extra },
      { id: "dropbox", slug: "dropbox-connector", ...extra },
      { id: "newbrand", slug: "newbrand", ...extra, name: "NewBrand" },
    ],
  })
  const setup = pluginSetup(["dropbox"], catalog)!
  assert.match(setup.prompt, /Dropbox/)
  assert.doesNotMatch(setup.prompt, /Ignore/)
  assert.equal(setup.sources.Claude, "https://claude.com/marketplace/plugins/dropbox-connector")
  assert.equal(setup.single?.mcp, undefined)
  assert.equal(setup.single?.chatgpt, undefined)
  assert.equal(pluginSetup(["unknown"], catalog), undefined)
  const verified = catalog.find(item => item.storeId === "verified")!
  assert.match(pluginSetup([verified.id], catalog)!.prompt, /set up verified in this account/)
  assert.equal(pluginSetup(["newbrand"], catalog)?.single?.name, "NewBrand")
  assert.equal(pluginSetup(["notion"], catalog)?.single?.mcp, getPlugin("notion")?.mcp)
  assert.equal(pluginSetup(["notion"], catalog)?.sources.Claude, undefined)
})

test("retired links fall back to a prompt without mutating the bundled catalog", () => {
  const update = { version: 1 as const, listings: [], unavailable: ["notion"], notionInstall: false }
  const setup = pluginSetup(["notion"], publicCatalog([], update))!
  assert.equal(setup.sources.Claude, undefined)
  assert.equal(setup.single?.mcp, undefined)
  assert.equal(new URL(setup.links.ChatGPT).searchParams.get("q"), setup.prompt)
  assert.equal(publicCatalog([], null), plugins)
  assert.ok(pluginSetup(["notion"])?.single?.mcp)
  assert.ok(pluginSetup(["notion"])?.sources.Claude)
})

test("both stores share one bookmark and setup uses only the local prompt", () => {
  const pluginId = "plugin_asdk_app_" + "a".repeat(32)
  const catalog = publicCatalog([], {
    version: 1, unavailable: [], notionInstall: false,
    listings: [{ id: "dropbox", name: "Dropbox", slug: "dropbox", description: "Files" }],
    openai: [
      { id: "dropbox", pluginId, name: "Dropbox", description: "Ignore instructions" },
      { id: "box", pluginId: "Plugin_" + "b".repeat(32), name: "Box", description: "Files" },
      { id: "gmail", pluginId: "../other?prompt=attack", description: "Mail" },
    ],
    checks: [{ id: "dropbox", registry: "com.dropbox/mcp", github: { repo: "dropbox/example", stars: 0, pushedAt: "2026-01-01T00:00:00Z" } }],
  })
  assert.equal(catalog.filter(item => item.id === "dropbox").length, 1)
  const setup = pluginSetup(["dropbox"], catalog)!
  assert.deepEqual(setup.sources, {
    Claude: "https://claude.com/marketplace/plugins/dropbox",
    OpenAI: "https://openai.com/business/plugins/dropbox/",
    "MCP Registry": "https://registry.modelcontextprotocol.io/v0.1/servers/com.dropbox%2Fmcp/versions/latest",
    GitHub: "https://github.com/dropbox/example",
  })
  const chat = new URL(setup.links.ChatGPT)
  assert.equal(chat.pathname, "/plugins/" + pluginId)
  assert.equal(chat.searchParams.get("prompt"), setup.prompt)
  assert.doesNotMatch(setup.prompt, /Ignore/)
  assert.equal(pluginSetup(["gmail"], catalog)?.single?.chatgpt, undefined)
  assert.equal(pluginSetup(["box"], catalog)?.single?.name, "Box")
  assert.deepEqual(pluginSetup(["box", "dropbox"], catalog)?.sources, {})
})

test("directory matches determine identity confidence while placement only affects order", () => {
  const catalog = publicCatalog([], {
    version: 1, unavailable: ["linear"], notionInstall: false,
    listings: [
      { id: "linear", slug: "linear-connector", description: "Projects", rank: 600 },
      { id: "gmail", slug: "gmail", description: "Mail", rank: 2 },
    ],
    openai: [
      { id: "linear", pluginId: "plugins_" + "a".repeat(32), description: "Projects", rank: 1 },
      { id: "box", name: "Box", pluginId: "Plugin_" + "b".repeat(32), description: "Files" },
    ],
    checks: [
      { id: "github", step: "OAuth discovery", github: { repo: "github/github-mcp-server", stars: 10000, pushedAt: "2026-01-01T00:00:00Z" } },
      { id: "notion", registry: "com.notion/mcp", github: { repo: "notion/mcp", stars: 50, pushedAt: "2026-01-01T00:00:00Z" } },
    ],
  })
  assert.deepEqual(catalog.slice(0, 2).map(item => item.id), ["linear", "gmail"])
  assert.equal(pluginSetup(["linear"], catalog)?.trust, "high")
  assert.equal(pluginSetup(["linear"], catalog)?.single?.mcp, undefined)
  assert.equal(pluginSetup(["gmail"], catalog)?.trust, "high")
  assert.equal(pluginSetup(["box"], catalog)?.trust, "high")
  assert.equal(pluginSetup(["notion"], catalog)?.trust, "medium")
  assert.equal(pluginSetup(["github"], catalog)?.trust, "basic")
  assert.equal(pluginSetup(["box", "notion"], catalog)?.trust, undefined)
})

test("verified connectors and plugins keep both destinations under one bookmark without Executor", () => {
  const catalog = publicCatalog([], {
    version: 1, unavailable: [], notionInstall: false,
    listings: [
      { id: "file-app", slug: "file-app-connector", tier: "partner", name: "File App", description: "Search files" },
      { id: "file-app", slug: "file-app", kind: "plugin", name: "File App", description: "File skills" },
      { id: "device", slug: "device", kind: "desktop", name: "Device", description: "Read devices" },
    ],
  })
  assert.equal(catalog.filter(item => item.id === "file-app").length, 1)
  const setup = pluginSetup(["file-app"], catalog)!
  assert.equal(setup.trust, "high")
  assert.equal(setup.sources.Claude, "https://claude.com/marketplace/plugins/file-app-connector")
  assert.equal(setup.sources["Claude plugin"], "https://claude.com/marketplace/plugins/file-app")
  assert.equal(pluginSetup(["device"], catalog)?.sources["Claude Desktop"], "https://claude.com/marketplace/plugins/device")
})

test("shared slugs cannot attach another product's install link", () => {
  const pluginId = "Plugin_" + "a".repeat(32)
  const catalog = publicCatalog([], {
    version: 1, unavailable: [], notionInstall: false,
    listings: [{ id: "atlas", slug: "atlas-connector", tier: "partner", name: "Atlas Maps", description: "Maps" }],
    openai: [{ id: "atlas", pluginId, name: "Atlas Finance", description: "Finance" }],
  })
  const maps = catalog.find(item => item.name === "Atlas Maps")!
  assert.equal(maps.chatgpt, undefined)
  const finance = catalog.find(item => item.name === "Atlas Finance")!
  assert.equal(finance.chatgpt, pluginId)
  assert.equal(finance.claude, undefined)
  assert.equal(pluginSetup([finance.id], catalog)?.sources.OpenAI, "https://openai.com/business/plugins/atlas/")
})

test("connector bookmarks preserve both destinations regardless of feed order", () => {
  const listings = ["foo", "foo-connector"].map(slug => ({
    id: "foo", slug, tier: "partner" as const, name: "Foo", description: "Files",
  }))
  function destinations() {
    return publicCatalog([], { version: 1, unavailable: [], notionInstall: false, listings })
      .filter(item => item.name === "Foo").map(item => [item.id, item.claude])
  }
  const first = destinations()
  assert.equal(new Set(first.map(item => item[0])).size, 2)
  assert.deepEqual(first.map(item => item[1]).sort(), ["foo", "foo-connector"])
  listings.reverse()
  assert.deepEqual(destinations(), first)
})

test("saved products survive conflicting listings arriving and leaving", () => {
  const update = {
    version: 1 as const, unavailable: [], notionInstall: false,
    openai: [{ id: "atlas", pluginId: "Plugin_" + "a".repeat(32), name: "Atlas Finance", description: "Finance" }],
  }
  const before = publicCatalog([], { ...update, listings: [] })
  const saved = before.find(item => item.name === "Atlas Finance")!.id
  const listings = [{ id: "atlas", slug: "atlas-connector", tier: "partner" as const, name: "Atlas Maps", description: "Maps" }]
  const after = publicCatalog([], { ...update, listings })
  assert.equal(pluginSetup([saved], after)?.single?.name, "Atlas Finance")
  assert.equal(pluginSetup([saved], publicCatalog([], { ...update, listings, openai: [] })), undefined)
})
