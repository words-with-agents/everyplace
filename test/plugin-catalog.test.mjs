import assert from "node:assert/strict"
import { test } from "node:test"
import { McpFetchError } from "is-mcp-ok"
import { plugins } from "../packages/ai-plugins/src/index.ts"
import { checkMcp, inspectCatalog, listings, marketplace, selectListings, servers } from "../scripts/plugin-catalog.mjs"

const remote = {
  slug: "dropbox-connector", title: "Dropbox", rank: 1, verifiedTier: "partner", type: "remote",
  serverUrl: servers.get("dropbox"), worksWith: ["claude"], beta: false, oneLiner: "Find files",
}
const apps = [{ id: "dropbox", name: "Dropbox", package: "@executor.sh/dropbox" }]

function stream(items) {
  const row = "25:" + JSON.stringify([{ data: { items } }]) + "\n"
  return [row.slice(0, 40), row.slice(40)].map(part => "<script>self.__next_f.push(" + JSON.stringify([1, part]) + ")</script>").join("")
}

test("read split records without evaluating page scripts and reject incomplete snapshots", () => {
  const items = [remote, ...Array(100).fill({})]
  assert.deepEqual(listings("<script>throw 1</script>" + stream(items)), items)
  assert.throws(() => listings(stream([remote])), /Incomplete/)
  assert.throws(() => listings(stream(Array(100).fill({ ...remote, rank: null }))), /Incomplete/)
  assert.throws(() => listings("unavailable"), /Missing/)
})

test("discovery needs a unique partner listing, matching package and high rank", () => {
  assert.equal(selectListings([remote], apps, [])[0].name, "Dropbox")
  assert.equal(selectListings([remote], apps, apps)[0].id, "dropbox")
  for (const change of [
    { type: "local" }, { rank: 26 }, { rank: 0 }, { verifiedTier: "community" }, { beta: true },
    { title: "Other" }, { slug: "../dropbox" }, { worksWith: ["claude-code"] }, { serverUrl: "http://example.org" },
  ]) assert.deepEqual(selectListings([{ ...remote, ...change }], apps, apps), [])
  assert.deepEqual(selectListings([remote, remote], apps, apps), [])
  assert.deepEqual(selectListings([remote], [{ ...apps[0], package: "unrelated" }], apps), [])
  assert.deepEqual(selectListings([remote], apps, [{ id: "dropbox", name: "Other" }]), [])
  const notion = { id: "notion", name: "Notion", package: "@executor.sh/notion" }
  assert.deepEqual(selectListings([{ ...remote, title: "Notion", slug: "notion" }], [notion], []), [])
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

const baseline = plugins.filter(plugin => plugin.claude)
const index = JSON.stringify({ apps: baseline.map(({ id, name }) => ({ id, name, package: "@executor.sh/" + id })) })
const page = stream([...baseline.map(plugin => ({
  ...remote, slug: plugin.claude, title: plugin.name, serverUrl: servers.get(plugin.id),
})), ...Array(100).fill({})])

test("a broken source cannot produce a replacement catalog", async () => {
  await assert.rejects(inspectCatalog([], assert.fail, { download: async url => url === marketplace ? page : '{"apps":[]}' }), /Too few known/)
})

test("withdraw changed listings and confirmed removals while keeping transient failures separate", async () => {
  const reports = []
  const result = await inspectCatalog([], (...args) => reports.push(args), {
    previous: { version: 1, listings: [], unavailable: ["figma", "notion", "dropbox"], notionInstall: true },
    async download(url) {
      if (url === marketplace) return page
      if (url.endsWith("index.json")) return index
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
  assert.equal(result.listings.length, baseline.length - 2)
  assert.ok(!result.listings.some(item => item.id === "gmail"))
  assert.equal(result.notionInstall, false)
  assert.deepEqual(result.unavailable, ["figma", "github", "dropbox"])
  assert.ok(result.listings.some(item => item.id === "notion"))
  assert.deepEqual(reports.filter(row => row[3]).map(row => row[0]).sort(), ["figma", "github", "gmail", "notion"])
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
