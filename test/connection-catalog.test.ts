import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import sharp from "sharp"
import { safeParse } from "valibot"
import { plugins } from "@everyplace/ai-plugins"
import { ItemBody } from "../server/utils/everyplace-schemas.ts"
import { connectionCatalog, connectionConfig, decodeCatalogSnapshot, directServers, logoSpriteVersion, logoStyle, logosPerSheet, logosPerSide, searchCatalog } from "../app/utils/connection-catalog.ts"
import whitePlates from "../app/utils/logo-plates.json" with { type: "json" }
import docsProviders from "../scripts/plugin-catalog-docs.json" with { type: "json" }
import { hashSpriteSheets, orderCatalogApps } from "../scripts/update-connection-catalog.mjs"
import rawCatalog from "../public/executor-catalog.v2.json" with { type: "json" }

const catalog = decodeCatalogSnapshot(rawCatalog)

test("the public Executor snapshot keeps the catalog order with one local logo per app", async () => {
  assert.ok(catalog.length > 1800)
  assert.equal(new Set(catalog.map(app => app.id)).size, catalog.length)
  assert.deepEqual(catalog.slice(0, 3).map(app => app.id), ["gmail", "google-calendar", "google-drive"])
  assert.match(logoSpriteVersion, /^[a-f0-9]{8}$/)

  const sheetCount = Math.ceil(catalog.length / logosPerSheet)
  const expectedSidePx = logosPerSide * 40
  const sheetsByPrefix = new Map<string, Buffer[]>()
  for (const prefix of ["executor-logos", "executor-logos-dark"]) {
    const buffers: Buffer[] = []
    for (let sheet = 0; sheet < sheetCount; sheet++) {
      const fileUrl = new URL(`../public/${prefix}-${sheet}.webp`, import.meta.url)
      assert.ok(existsSync(fileUrl), `missing ${prefix}-${sheet}.webp`)
      const buf = await readFile(fileUrl)
      const meta = await sharp(buf).metadata()
      assert.equal(meta.width, expectedSidePx)
      assert.equal(meta.height, expectedSidePx)
      buffers.push(buf)
    }
    sheetsByPrefix.set(prefix, buffers)
  }
  assert.equal(logoSpriteVersion, hashSpriteSheets(sheetsByPrefix))

  for (const [index, app] of catalog.entries()) {
    assert.equal(app.icon, index)
    const sheet = Math.floor(index / logosPerSheet)
    const x = index % logosPerSide
    const y = Math.floor(index / logosPerSide) % logosPerSide
    const style = logoStyle(app.icon)
    assert.equal(style["--logo-light"], `url(/executor-logos-${sheet}.webp?v=${logoSpriteVersion})`)
    assert.equal(style["--logo-dark"], `url(/executor-logos-dark-${sheet}.webp?v=${logoSpriteVersion})`)
    assert.equal(style.backgroundSize, `${logosPerSide}em`)
    assert.equal(style.backgroundPosition, `-${x}em -${y}em`)
  }
  assert.equal(logoStyle(logosPerSheet - 1).backgroundPosition, `-${logosPerSide - 1}em -${logosPerSide - 1}em`)
  assert.equal(logoStyle(logosPerSheet).backgroundPosition, "-0em -0em")
})

test("repacked sprite layout keeps /catalog plugins, GuidedSkill defaults, and AppPicker All on sheet 0", () => {
  const byId = new Map(catalog.map(app => [app.id, app]))

  for (const plugin of plugins) {
    const entry = byId.get(plugin.id)
    assert.ok(entry, `built-in plugin ${plugin.id} missing from snapshot`)
    assert.equal(Math.floor(entry.icon / logosPerSheet), 0, `built-in plugin ${plugin.id} should sit on sheet 0`)
  }

  for (const id of Object.keys(docsProviders)) {
    const entry = byId.get(id)
    if (entry) assert.equal(Math.floor(entry.icon / logosPerSheet), 0, `docs plugin ${id} should sit on sheet 0`)
  }

  for (const id of ["granola", "wispr-flow", "gmail", "notion", "linear", "todoist", "slack", "google-sheets"]) {
    const entry = byId.get(id)
    assert.ok(entry, `GuidedSkill default ${id} missing from snapshot`)
    assert.equal(Math.floor(entry.icon / logosPerSheet), 0, `GuidedSkill default ${id} should sit on sheet 0`)
  }

  const firstPage = connectionCatalog(catalog).slice(0, 60)
  const sheets = new Set(firstPage.filter(app => app.icon !== undefined).map(app => Math.floor(app.icon! / logosPerSheet)))
  assert.deepEqual([...sheets], [0], "AppPicker All first 60 apps should stay on sheet 0")

  // Repacking order is deterministic and already applied to the snapshot on disk.
  assert.deepEqual(orderCatalogApps(catalog).map(app => app.id), catalog.map(app => app.id))
})

test("only low-contrast marks get a white backing on the dark canvas", () => {
  assert.equal(new Set(whitePlates).size, whitePlates.length)
  assert.deepEqual(whitePlates, [...whitePlates].sort((a, b) => a - b))
  for (const icon of whitePlates) {
    assert.ok(Number.isInteger(icon) && icon >= 0 && icon < catalog.length)
  }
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
