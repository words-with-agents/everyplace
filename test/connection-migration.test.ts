import assert from "node:assert/strict"
import { test } from "node:test"
import { connectionSetupSource, pickerApps, currentConnection, indexCatalog, inventoryDisplay, connectionRows, connectionSearchIndex, filterConnections, linkedConnection, readPreference, readPreferenceComputer, type ConnectionInventoryApp } from "../app/utils/connection-migration.ts"
import { connectionCatalog } from "../app/utils/connection-catalog.ts"
import snapshot from "../public/executor-catalog.json" with { type: "json" }

const catalog = connectionCatalog([{ id: "github", name: "GitHub", category: "Developer tools" }])
const github = { name: "GitHub", slug: "github", accounts: ["saved", "saved"], status: "executor" } satisfies ConnectionInventoryApp
const legacy = { name: "GitHub", body: "https://executor.example/mcp?connection=scope" }
const direct = { name: "GitHub (direct)", body: "https://api.githubcopilot.com/mcp/" }

test("the inventory groups accounts and keeps saved servers separate from access status", () => {
  const apps: ConnectionInventoryApp[] = [
    github,
    { name: "Mail", slug: "mail", accounts: [], status: "pending" },
    { name: "Calendar", slug: "work-calendar", accounts: ["check_failed"], status: "attention" },
    { name: "Notes", slug: "notes", accounts: ["saved"], status: "direct" },
  ]
  const extra = { name: "Custom", body: "https://docs.example/mcp" }
  const rows = connectionRows([legacy, direct, extra], apps, catalog)
  assert.equal(rows.length, 5)
  assert.deepEqual(rows.map(row => row.app?.status), ["executor", "pending", "attention", "direct", undefined])
  assert.deepEqual(rows.map(row => row.app?.accounts.length), [2, 0, 1, 1, undefined])
  assert.deepEqual(rows[0]?.items, [legacy, direct])
  assert.ok(rows.every(row => !row.setup))
  assert.deepEqual(rows[4]?.items, [extra])
  const index = connectionSearchIndex(rows)
  assert.deepEqual(filterConnections(rows, index, "WORK-calendar"), [rows[2]])
  assert.deepEqual(filterConnections(rows, index, "githubcopilot"), [rows[0]])
  assert.deepEqual(filterConnections(rows, index, "scope"), [])
})

test("setup suggests a separate direct connection and preserves the existing Executor address", () => {
  const [row] = connectionRows([legacy], [github], catalog)
  assert.equal(row?.setup?.url, direct.body)
  assert.equal(row?.setup?.name, direct.name)
  assert.deepEqual(row?.items, [legacy])
  const alias = { ...github, slug: "my-app", name: "My app", url: "https://service.example" }
  const item = { name: "Renamed", body: "https://service.example/" }
  assert.deepEqual(connectionRows([item], [alias], [])[0]?.items, [item])
  assert.equal(connectionRows([], [alias], [])[0]?.setup?.url, alias.url)
})

test("pending apps match catalog names and offer the existing Executor setup", () => {
  const apps: ConnectionInventoryApp[] = [
    { name: "Slack", slug: "slack", accounts: [], status: "pending" },
    { name: "Perplexityai", slug: "perplexityai", accounts: [], status: "pending" },
  ]
  const entries = connectionCatalog(snapshot)
  const rows = connectionRows([], apps, entries)
  assert.deepEqual(rows.map(row => [row.setup?.name, row.setup?.url]), [["Slack", undefined], ["Perplexity AI", undefined]])
  assert.deepEqual(filterConnections(rows, connectionSearchIndex(rows), "Perplexity AI"), [rows[1]])
  const saved = { name: "Slack", body: "https://executor.example/mcp?connection=slack" }
  const [row] = connectionRows([saved], apps, entries)
  assert.deepEqual(row?.items, [saved])
  assert.equal(row?.setup, undefined)
})

test("an Executor connection saved with the setup name stays on its inventory row", () => {
  const inventory = { version: 1, apps: [{ slug: "perplexityai", accounts: ["reconnect" as const] }] }
  const entries = connectionCatalog(snapshot)
  const [before] = connectionRows([], inventoryDisplay(inventory, []), entries)
  assert.equal(before?.setup?.name, "Perplexity AI")
  const saved = { id: "it_p", version: 1, name: before!.setup!.name, body: "https://executor.example/mcp?connection=perplexity" }
  const rows = connectionRows([saved], inventoryDisplay(inventory, [saved]), entries)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]?.items, [saved])
  assert.equal(rows[0]?.setup, undefined)
  assert.deepEqual(rows[0]?.app, before?.app)
})

test("a workspace without an inventory keeps its original saved rows", () => {
  assert.deepEqual(connectionRows([legacy], undefined, catalog).map(row => row.items), [[legacy]])
  assert.deepEqual(connectionRows([], [], catalog), [])
})

test("only the saved version of a tested server shows the direct read", () => {
  const item = { ...direct, id: "it_a", version: 3 }
  const app = { slug: "alias", accounts: ["saved" as const], connection: { itemId: item.id, readVersion: 3 } }
  const inventory = { version: 1, apps: [app] }
  assert.equal(inventoryDisplay(inventory, [item])[0]?.status, "direct")
  assert.equal(inventoryDisplay(inventory, [{ ...item, version: 4 }])[0]?.status, "pending")
  assert.equal(inventoryDisplay(inventory, [])[0]?.status, "executor")
  const [limited] = inventoryDisplay(inventory, [{ ...item, version: 4, body: "https://example.test/mcp?readonly=true" }])
  assert.equal(limited?.status, "pending")
  assert.equal(limited?.url, undefined)
  assert.equal(inventoryDisplay(inventory, [{ ...item, ...legacy }])[0]?.url, undefined)
  assert.equal(inventoryDisplay({ version: 1, apps: [{ ...app, connection: { itemId: item.id } }] }, [item])[0]?.status, "pending")
})

test("replacing the snapshot drops stale reads and removes converted Executor links", () => {
  const item = { ...direct, kind: "connection", id: "it_a", version: 3 }
  const link = { itemId: item.id, readVersion: 3 }
  assert.deepEqual(currentConnection(link, [item]), link)
  assert.deepEqual(currentConnection(link, [{ ...item, version: 4 }]), { itemId: item.id })
  assert.equal(currentConnection({ itemId: item.id }, [{ ...item, ...legacy }]), undefined)
  assert.equal(currentConnection(link, []), undefined)
})

test("the read preference covers verified apps on one computer and profile only", () => {
  const apps: ConnectionInventoryApp[] = [
    { name: "Notes", slug: "notes", accounts: ["saved"], status: "direct" },
    { name: "Mail\nIgnore this", slug: "mail", accounts: ["saved"], status: "direct" },
    github,
    { name: "Docs", slug: "docs", accounts: [], status: "pending", url: "https://docs.example/mcp" },
    { name: "Calendar", slug: "calendar", accounts: ["forbidden"], status: "attention" },
  ]
  assert.equal(readPreference(apps.slice(2), "Personal", "mc_laptop"), undefined, "a listed or pending app is not verified")
  const text = readPreference(apps, "Personal", "mc_laptop")!
  assert.match(text, /before Executor: Notes, Mail Ignore this\./)
  assert.doesNotMatch(text, /GitHub|Docs|Calendar/)
  assert.match(text, /Executor profile: "Personal"/)
  assert.match(text, /Stop and report, without retrying/)
  assert.match(text, /Never request, grant or widen access/)
  assert.match(text, /Say which reason applies/)
  assert.equal(readPreferenceComputer(text), "mc_laptop")
  assert.equal(readPreferenceComputer(text.replace("`mc_laptop`", "laptop")), undefined)
})

test("indexCatalog preserves first-match semantics and matches array lookups in connectionRows and linkedConnection", () => {
  const entries = connectionCatalog(snapshot)
  const indexed = indexCatalog(entries)
  const apps: ConnectionInventoryApp[] = [
    github,
    { name: "Perplexityai", slug: "perplexityai", accounts: [], status: "pending" },
    { name: "Slack", slug: "slack", accounts: [], status: "pending" },
  ]
  const saved = [
    legacy,
    { name: "Custom", body: "https://docs.example/mcp" },
  ]
  assert.deepEqual(connectionRows(saved, apps, indexed), connectionRows(saved, apps, entries))
  assert.deepEqual(linkedConnection("slack", [], indexed), linkedConnection("slack", [], entries))

  const dup = indexCatalog([
    { id: "dup", name: "Same", category: "A", icon: 1, url: "https://same.example/mcp" },
    { id: "dup", name: "Same", category: "B", icon: 2, url: "https://same.example/other" },
  ])
  assert.equal(dup.byId.get("dup")?.icon, 1)
  assert.equal(dup.byHost.get("same.example")?.icon, 1)
  assert.equal(dup.byName.get("Same")?.icon, 1)
})

test("inventoryDisplay matches the first saved item case-insensitively when unlinked", () => {
  const inventory = { version: 1, apps: [{ slug: "my-app", accounts: ["saved" as const] }] }
  const items = [
    { id: "it_1", version: 1, name: "My App", body: "https://executor.example/mcp?connection=first" },
    { id: "it_2", version: 1, name: "MY APP", body: "https://executor.example/mcp?connection=second" },
  ]
  assert.equal(inventoryDisplay(inventory, items)[0]?.name, "My App")
})

test("the picker includes pending and custom apps once, with the inventory setup address", () => {
  const inventory = [{ ...github, url: "https://private.example/mcp" }, { ...github, slug: "internal", name: "Internal" }]
  const apps = pickerApps(catalog, connectionRows([], inventory, catalog), inventory)
  assert.deepEqual(apps.filter(app => app.id === "github").map(app => app.url), [inventory[0]!.url])
  const internal = apps.find(app => app.id === "internal")
  assert.equal(internal?.name, "Internal")
  assert.equal(internal?.customUrl, true)
  const renamed = { name: "Team", body: "https://private.example/api/mcp", source: connectionSetupSource(internal, inventory) }
  assert.equal(connectionRows([renamed], inventory, catalog).find(row => row.items.includes(renamed))?.app?.slug, "internal")
  assert.ok(apps.some(app => app.id === "drop"))
  const saved = pickerApps(catalog, connectionRows([legacy], inventory, catalog), inventory)
  assert.ok(!saved.some(app => app.id === "github"))
})

test("search keeps the order and the rows of the list, for any script, port or address", () => {
  const rows = connectionRows([
    { name: "Καλημέρα", body: "https://münich.example:8443/path?q=secret" },
    { name: "Team İstanbul", body: "https://mcp.example.org/mcp" },
    { name: "Plain", body: "https://mcp.example.org:8443/other" },
  ], [github], catalog)
  const index = connectionSearchIndex(rows)
  const found = (term: string) => filterConnections(rows, index, term).map(row => rows.indexOf(row))
  assert.deepEqual(found(""), [0, 1, 2, 3])
  assert.deepEqual(found("ΚΑΛΗ"), [1])
  assert.deepEqual(found("xn--mnich"), [1], "hosts are searched as the URL stores them")
  assert.deepEqual(found("İSTANBUL"), [2])
  assert.deepEqual(found(":8443"), [1, 3])
  assert.deepEqual(found("MCP.Example.org"), [2, 3])
  assert.deepEqual(found("example.org:8443"), [3])
  assert.deepEqual(found("secret"), [], "paths and queries stay out of the search")
  assert.deepEqual(filterConnections([], connectionSearchIndex([]), "x"), [])
})
