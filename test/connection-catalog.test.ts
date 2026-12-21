import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { test } from "node:test"
import { safeParse } from "valibot"
import { ItemBody } from "../server/utils/everyplace-schemas.ts"
import { connectionCatalog, connectionConfig, directServers, logoStyle, logosPerSheet, searchCatalog } from "../app/utils/connection-catalog.ts"
import catalog from "../public/executor-catalog.json" with { type: "json" }

test("the public Executor snapshot keeps the catalog order with one local logo per app", () => {
  assert.ok(catalog.length > 1800)
  assert.equal(new Set(catalog.map(app => app.id)).size, catalog.length)
  assert.deepEqual(catalog.slice(0, 3).map(app => app.id), ["gmail", "google-calendar", "google-drive"])
  for (const [index, app] of catalog.entries()) {
    assert.equal(app.icon, index)
    const sheet = Math.floor(index / logosPerSheet)
    assert.equal(logoStyle(app.icon)["--logo-light"], `url(/executor-logos-${sheet}.webp)`)
    assert.equal(logoStyle(app.icon)["--logo-dark"], `url(/executor-logos-dark-${sheet}.webp)`)
    if (index % logosPerSheet === 0) {
      assert.ok(existsSync(new URL(`../public/executor-logos-${sheet}.webp`, import.meta.url)))
      assert.ok(existsSync(new URL(`../public/executor-logos-dark-${sheet}.webp`, import.meta.url)))
    }
  }
  assert.equal(logoStyle(logosPerSheet - 1).backgroundPosition, "-11em -11em")
  assert.equal(logoStyle(logosPerSheet).backgroundPosition, "-0em -0em")
})

test("only low-contrast marks get a white backing on the dark canvas", () => {
  const plate = (id: string) => logoStyle(catalog.find(app => app.id === id)!.icon)["--logo-plate"]
  assert.equal(plate("ashby"), "#fff")
  assert.equal(plate("twitter"), "transparent")
  assert.equal(plate("gmail"), "transparent")
})

test("catalog search combines names, IDs and categories with the active filter", () => {
  assert.equal(searchCatalog(catalog, "  twiTTER ", "All categories")[0]?.name, "X")
  assert.equal(searchCatalog(catalog, "GOOGLE DRIVE", "File management & storage")[0]?.id, "google-drive")
  assert.deepEqual(searchCatalog(catalog, "Google Drive", "Email"), [])
  assert.equal(searchCatalog(catalog, "Scheduling", "All categories")[0]?.id, "google-calendar")
})

test("only services with known MCP addresses support direct setup", () => {
  const direct = searchCatalog(connectionCatalog(catalog), "", "Direct MCP")
  assert.deepEqual(new Set(direct.map(app => app.id)), new Set(["landingfolio", "drop", "superx", "openseo", "vitehub", "wispr-flow", ...directServers.keys()]))
  assert.equal(directServers.get("github"), "https://api.githubcopilot.com/mcp/")
})

test("Gmail and Google Calendar stay on the Executor setup path", () => {
  const apps = connectionCatalog(catalog)
  for (const id of ["gmail", "google-calendar"]) {
    assert.ok(apps.some(app => app.id === id && !app.url))
    assert.ok(!searchCatalog(apps, id, "Direct MCP").some(app => app.id === id))
  }
})

test("official hosted apps are searchable by name under Direct MCP", () => {
  for (const [name, url] of [
    ["Airtable", "https://mcp.airtable.com/mcp"],
    ["Cloudflare", "https://mcp.cloudflare.com/mcp"],
    ["PostHog", "https://mcp.posthog.com/mcp"],
    ["Wispr Flow", "https://api.wisprflow.ai/connect/mcp"],
    ["OpenSEO", "https://app.openseo.so/mcp"],
    ["ViteHub Console", "https://console.vitehub.dev/mcp/account"],
    ["Vercel", "https://mcp.vercel.com"],
  ] as const) {
    const [app] = searchCatalog(connectionCatalog(catalog), name, "Direct MCP")
    assert.equal(app?.name, name)
    assert.equal(app?.url, url)
  }
})

test("hosted Drop can be added directly without mapping a custom Executor slug", () => {
  const apps = connectionCatalog(catalog)
  const [drop] = searchCatalog(apps, "drop", "Direct MCP")
  assert.equal(drop?.name, "Drop")
  assert.equal(drop?.url, "https://drop.vitehub.dev/mcp")
  assert.equal(drop?.icon, undefined)
  assert.equal(directServers.has("drop"), false)
  assert.equal(searchCatalog(apps, "drop", "All categories")[0], drop)
  assert.equal(searchCatalog(apps, "dropbox", "Direct MCP").length, 0)
})

test("SuperX only saves the public server address and leaves sign-in to the local client", () => {
  const [app] = searchCatalog(connectionCatalog(catalog), "superx", "Direct MCP")
  const url = "https://api.superx.so/v1/mcp"
  assert.equal(app?.url, url)
  assert.equal(directServers.has("superx"), false)
  const accepts = (body: string) => safeParse(ItemBody, { kind: "connection", name: "SuperX", body }).success
  assert.ok(accepts(url))
  for (const suffix of ["/example", "?key=example", "#example"]) assert.ok(!accepts(url + suffix))
  assert.ok(accepts("https://team.example/mcp?connection=123"))
})

test("Landingfolio copies a client-side bearer placeholder and only saves the public URL", () => {
  const [app] = searchCatalog(connectionCatalog(catalog), "Landingfolio", "Direct MCP")
  const url = "https://mcp.landingfolio.com/mcp"
  assert.equal(app?.url, url)
  const accepts = (body: string) => safeParse(ItemBody, { kind: "connection", name: "Landingfolio", body }).success
  assert.ok(accepts(url))
  for (const suffix of ["/example", "?token=example", "#example"]) assert.ok(!accepts(url + suffix))

  const explicitPort = "https://mcp.landingfolio.com:443/mcp"
  assert.ok(accepts(explicitPort))
  const other = "https://other.example/mcp"
  assert.deepEqual(JSON.parse(connectionConfig([
    { name: "Design research", body: url },
    { name: "Explicit default port", body: explicitPort },
    { name: "Landingfolio lookalike", body: other },
  ])), { mcpServers: {
    "Design research": { type: "http", url, headers: { Authorization: "Bearer YOUR_LANDINGFOLIO_TOKEN" } },
    "Explicit default port": { type: "http", url: explicitPort, headers: { Authorization: "Bearer YOUR_LANDINGFOLIO_TOKEN" } },
    "Landingfolio lookalike": { type: "http", url: other },
  } })
})
