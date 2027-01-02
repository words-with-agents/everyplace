import type { Inventory } from "../../shared/connection-inventory.ts"
import type { CatalogApp } from "./connection-catalog.ts"
import { isDirectConnection } from "../../shared/read-preference.ts"

export type ConnectionInventoryApp = {
  slug: string
  name: string
  accounts: string[]
  status: "pending" | "executor" | "direct" | "attention"
  url?: string
}

type Connection = { name: string; body: string; source?: string }
const appSetupSource = (slug: string) => `app-setup:${slug}`

export function connectionSetupSource(app: CatalogApp | undefined, inventory: ConnectionInventoryApp[]) {
  if ((app?.url || app?.customUrl) && inventory.some(entry => entry.slug === app.id)) return appSetupSource(app.id)
}

export function connectionHost(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export interface CatalogIndex {
  apps: readonly CatalogApp[]
  byId: Map<string, CatalogApp>
  byHost: Map<string, CatalogApp>
  byName: Map<string, CatalogApp>
}

const catalogIndexCache = new WeakMap<readonly CatalogApp[], CatalogIndex>()

export function indexCatalog(catalog: readonly CatalogApp[]): CatalogIndex {
  const cached = catalogIndexCache.get(catalog)
  if (cached) return cached
  const byId = new Map<string, CatalogApp>()
  const byHost = new Map<string, CatalogApp>()
  const byName = new Map<string, CatalogApp>()
  for (const app of catalog) {
    if (!byId.has(app.id)) byId.set(app.id, app)
    if (app.url) {
      const host = connectionHost(app.url)
      if (!byHost.has(host)) byHost.set(host, app)
    }
    if (!byName.has(app.name)) byName.set(app.name, app)
  }
  const index = { apps: catalog, byId, byHost, byName }
  catalogIndexCache.set(catalog, index)
  return index
}

export function availableConnectionApps(catalog: CatalogApp[], connections: Connection[], inventory: ConnectionInventoryApp[]) {
  const slugs = new Set(inventory.map(app => app.slug))
  const names = new Set(connections.map(connection => connection.name))
  const hosts = new Set(connections.map(connection => connectionHost(connection.body)))
  return catalog.filter(app => !slugs.has(app.id) && !names.has(app.name) && (!app.url || !hosts.has(connectionHost(app.url))))
}

export function pickerApps(catalog: CatalogApp[], rows: ConnectionRow<Connection>[], inventory: ConnectionInventoryApp[]) {
  const pending = rows.flatMap(({ app, items, setup, icon }) => {
    if (!app || items.length) return []
    return [setup ? { ...setup, icon } : { id: app.slug, name: app.name, category: "Connections", customUrl: true, icon }]
  })
  return [...pending, ...availableConnectionApps(catalog, rows.flatMap(row => row.items), inventory)]
}

type ConnectionItem = { kind: string; id: string; version: number; body: string }

export function currentConnection(
  connection: Inventory["apps"][number]["connection"],
  items: readonly ConnectionItem[] | Map<string, ConnectionItem>,
) {
  if (!connection) return
  const item = items instanceof Map
    ? items.get(connection.itemId)
    : items.find(entry => entry.kind === "connection" && entry.id === connection.itemId)
  if (!item || item.kind !== "connection" || !isDirectConnection(item.body)) return
  return connection.readVersion === item.version ? connection : { itemId: item.id }
}

export function recordDirectRead(
  inventory: Inventory | undefined,
  slug: string,
  item: ConnectionItem,
  items: Parameters<typeof currentConnection>[1],
) {
  if (!inventory?.apps.some(app => app.slug === slug) || item.kind !== "connection" || !isDirectConnection(item.body)) return
  let byId: Map<string, ConnectionItem>
  if (items instanceof Map) {
    byId = items
  } else {
    byId = new Map<string, ConnectionItem>()
    for (const entry of items) {
      if (entry.kind === "connection" && !byId.has(entry.id)) byId.set(entry.id, entry)
    }
  }
  return {
    version: inventory.version,
    apps: inventory.apps.map(app => ({
      ...app,
      connection: app.slug === slug ? { itemId: item.id, readVersion: item.version } : currentConnection(app.connection, byId),
    })),
  }
}

export function inventoryDisplay(inventory: Inventory | undefined, items: (Connection & { id: string; version: number })[]): ConnectionInventoryApp[] {
  const saved = new Map<string, Connection & { id: string; version: number }>()
  const byLowerName = new Map<string, string>()
  for (const item of items) {
    saved.set(item.id, item)
    const key = item.name.toLowerCase()
    if (!byLowerName.has(key)) byLowerName.set(key, item.name)
  }
  return (inventory?.apps ?? []).map(({ slug, accounts, connection }) => {
    const item = connection && saved.get(connection.itemId)
    const fallback = slug.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ")
    const name = item?.name ?? byLowerName.get(fallback.toLowerCase()) ?? fallback
    const url = item && new URL(item.body)
    const direct = item && isDirectConnection(item.body)
    const verified = direct && item.version === connection?.readVersion
    const status = verified ? "direct" : accounts.some(state => state !== "saved") ? "attention"
      : direct || !accounts.length ? "pending" : "executor"
    return { slug, accounts, name, status, url: direct && url && !url.search && !url.hash ? item.body : undefined }
  })
}

export type ConnectionRow<T extends Connection> = {
  app?: ConnectionInventoryApp
  catalogName?: string
  icon?: number
  items: T[]
  setup?: CatalogApp
}

export function canRecordDirectRead(app: ConnectionInventoryApp | undefined, item: Connection) {
  return !!app && isDirectConnection(item.body)
}

export function linkedConnection<T extends Connection>(id: string | null | undefined, rows: ConnectionRow<T>[], catalog?: readonly CatalogApp[] | CatalogIndex) {
  if (!id) return
  const row = rows.find(row => row.app?.slug === id)
  if (row) return { row, app: row.setup }
  const app = catalog ? ("byId" in catalog ? catalog.byId.get(id) : catalog.find(entry => entry.id === id)) : undefined
  if (!app) return
  if (!availableConnectionApps([app], rows.flatMap(row => row.items), []).length) return { saved: true }
  return { app }
}

export function connectionRows<T extends Connection>(items: T[], inventory: ConnectionInventoryApp[] = [], catalog: readonly CatalogApp[] | CatalogIndex) {
  const hrefs = items.map(item => new URL(item.body).href)
  const saved = new Set(hrefs)
  const names = new Set(items.map(item => item.name.toLowerCase()))
  let byId: Map<string, CatalogApp> | undefined
  if (inventory.length) {
    if ("byId" in catalog) {
      byId = catalog.byId
    } else {
      byId = new Map<string, CatalogApp>()
      for (const entry of catalog) if (!byId.has(entry.id)) byId.set(entry.id, entry)
    }
  }
  const bySource = new Map<string, ConnectionRow<T>>()
  const byAddress = new Map<string, ConnectionRow<T>>()
  const byName = new Map<string, ConnectionRow<T>>()
  const byExecutorSetupName = new Map<string, ConnectionRow<T>>()
  const rows: ConnectionRow<T>[] = []
  for (const app of inventory) {
    const suggestion = byId!.get(app.slug)
    const row: ConnectionRow<T> = { app, catalogName: suggestion?.name, icon: suggestion?.icon, items: [] }
    const url = app.url ?? suggestion?.url
    const name = app.name.toLowerCase()
    if (url) {
      const address = new URL(url).href
      byAddress.set(address, row)
      if (app.status !== "direct" && !saved.has(address)) {
        // Adding a direct route must leave the working Executor route in place.
        const label = names.has(name) ? app.name.slice(0, 55) + " (direct)" : app.name
        row.setup = { id: app.slug, name: label, category: "Direct MCP", url }
      }
    } else if (suggestion) {
      const setupName = suggestion.name.toLowerCase()
      byExecutorSetupName.set(setupName, row)
      if (!names.has(setupName)) row.setup = suggestion
    }
    bySource.set(appSetupSource(app.slug), row)
    byName.set(name, row)
    rows.push(row)
  }
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const name = item.name.toLowerCase()
    const setupRow = item.source ? bySource.get(item.source) : undefined
    const row = setupRow ?? byAddress.get(hrefs[i]!) ?? byName.get(name) ?? byExecutorSetupName.get(name)
    if (row) {
      row.items.push(item)
      if (!row.setup?.url || (setupRow && isDirectConnection(item.body))) row.setup = undefined
    } else rows.push({ items: [item] })
  }
  return rows
}

export function connectionSearchText({ app, catalogName, items }: ConnectionRow<Connection>) {
  return [app?.name, app?.slug, catalogName, ...items.flatMap(item => [item.name, new URL(item.body).host])].join(" ")
}

/** The lowercase text of each row, in row order. Build it once per list and pass it to `filterConnections`. */
export const connectionSearchIndex = (rows: ConnectionRow<Connection>[]) => rows.map(row => connectionSearchText(row).toLowerCase())

export function filterConnections<T extends Connection>(rows: ConnectionRow<T>[], index: string[], term: string) {
  const needle = term.toLowerCase()
  return rows.filter((_, i) => index[i]!.includes(needle))
}

export { readPreference, readPreferenceComputer, readPreferenceName } from "../../shared/read-preference.ts"
