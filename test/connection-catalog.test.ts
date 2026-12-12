import assert from "node:assert/strict"
import { test } from "node:test"
import { directServers, searchCatalog } from "../app/utils/connection-catalog.ts"
import catalog from "../public/executor-catalog.json" with { type: "json" }

test("the public Executor snapshot keeps the catalog order and only local icon names", () => {
  assert.ok(catalog.length > 1800)
  assert.equal(new Set(catalog.map(app => app.id)).size, catalog.length)
  assert.deepEqual(catalog.slice(0, 3).map(app => app.id), ["gmail", "google-calendar", "google-drive"])
  for (const app of catalog) {
    if (app.icon) assert.match(app.icon, /^[a-z0-9]+$/)
  }
})

test("catalog search combines names, IDs and categories with the active filter", () => {
  assert.equal(searchCatalog(catalog, "  twiTTER ", "All categories")[0]?.name, "X")
  assert.equal(searchCatalog(catalog, "GOOGLE DRIVE", "File management & storage")[0]?.id, "google-drive")
  assert.deepEqual(searchCatalog(catalog, "Google Drive", "Email"), [])
  assert.equal(searchCatalog(catalog, "Scheduling", "All categories")[0]?.id, "google-calendar")
})

test("only services with known MCP addresses support direct setup", () => {
  const direct = searchCatalog(catalog, "", "Direct MCP")
  assert.equal(direct.length, directServers.size)
  assert.equal(directServers.get("github"), "https://api.githubcopilot.com/mcp/")
  assert.equal(directServers.has("gmail"), false)
})
