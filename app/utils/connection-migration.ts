import type { Inventory } from "../../shared/connection-inventory.ts"
import type { CatalogApp } from "./connection-catalog.ts"

export type ConnectionInventoryApp = {
  slug: string
  name: string
  accounts: string[]
  status: "pending" | "executor" | "direct" | "attention"
  url?: string
}

type Connection = { name: string; body: string }
export function connectionHost(url: string) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function availableConnectionApps(catalog: CatalogApp[], connections: Connection[], inventory: ConnectionInventoryApp[]) {
  const slugs = new Set(inventory.map(app => app.slug))
  const names = new Set(connections.map(connection => connection.name))
  const hosts = new Set(connections.map(connection => connectionHost(connection.body)))
  return catalog.filter(app => !slugs.has(app.id) && !names.has(app.name) && (!app.url || !hosts.has(connectionHost(app.url))))
}

export function currentConnection(connection: Inventory["apps"][number]["connection"], items: { kind: string; id: string; version: number; body: string }[]) {
  if (!connection) return
  const item = items.find(item => item.kind === "connection" && item.id === connection.itemId)
  if (!item || new URL(item.body).searchParams.has("connection")) return
  return connection.readVersion === item.version ? connection : { itemId: item.id }
}

export function inventoryDisplay(inventory: Inventory | undefined, items: (Connection & { id: string; version: number })[]): ConnectionInventoryApp[] {
  const saved = new Map(items.map(item => [item.id, item]))
  return (inventory?.apps ?? []).map(({ slug, accounts, connection }) => {
    const item = connection && saved.get(connection.itemId)
    const fallback = slug.split("-").map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(" ")
    const name = item?.name ?? items.find(entry => entry.name.toLowerCase() === fallback.toLowerCase())?.name ?? fallback
    const url = item && new URL(item.body)
    const direct = url && !url.searchParams.has("connection") && !url.username && !url.password
    const verified = direct && item.version === connection?.readVersion
    const status = verified ? "direct" : accounts.some(state => state !== "saved") ? "attention"
      : direct || !accounts.length ? "pending" : "executor"
    return { slug, accounts, name, status, url: direct && !url.search && !url.hash ? item.body : undefined }
  })
}

export type ConnectionRow<T extends Connection> = {
  app?: ConnectionInventoryApp
  catalogName?: string
  icon?: number
  items: T[]
  setup?: CatalogApp
}

export function linkedConnection<T extends Connection>(id: string | null | undefined, rows: ConnectionRow<T>[], catalog?: CatalogApp[]) {
  if (!id) return
  const row = rows.find(row => row.app?.slug === id)
  if (row) return { row, app: row.setup }
  const app = catalog?.find(app => app.id === id)
  if (!app) return
  if (!availableConnectionApps([app], rows.flatMap(row => row.items), []).length) return { saved: true }
  return { app }
}

export function connectionRows<T extends Connection>(items: T[], inventory: ConnectionInventoryApp[] = [], catalog: CatalogApp[]) {
  const saved = new Set(items.map(item => new URL(item.body).href))
  const names = new Set(items.map(item => item.name.toLowerCase()))
  const byAddress = new Map<string, ConnectionRow<T>>()
  const byName = new Map<string, ConnectionRow<T>>()
  const byExecutorSetupName = new Map<string, ConnectionRow<T>>()
  const rows: ConnectionRow<T>[] = []
  for (const app of inventory) {
    const suggestion = catalog.find(entry => entry.id === app.slug)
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
    byName.set(name, row)
    rows.push(row)
  }
  for (const item of items) {
    const name = item.name.toLowerCase()
    const row = byAddress.get(new URL(item.body).href) ?? byName.get(name) ?? byExecutorSetupName.get(name)
    if (row) {
      row.items.push(item)
      if (!row.setup?.url) row.setup = undefined
    } else rows.push({ items: [item] })
  }
  return rows
}

export function connectionSearchText({ app, catalogName, items }: ConnectionRow<Connection>) {
  return [app?.name, app?.slug, catalogName, ...items.flatMap(item => [item.name, new URL(item.body).host])].join(" ")
}

export function matchesConnection(row: ConnectionRow<Connection>, term: string) {
  return connectionSearchText(row).toLowerCase().includes(term.toLowerCase())
}

export const readPreferenceName = "prefer-everyplace-reads.md"
const preferenceComputer = /^Computer: `(mc_[a-z0-9]{1,40})`$/m

/** The computer a generated read preference names, if its text still has that line. */
export function readPreferenceComputer(body: string) {
  return preferenceComputer.exec(body)?.[1]
}

/**
 * The opt-in instruction that sends reads through Everyplace for apps whose direct read is verified.
 * A saved address or a catalog entry alone never qualifies an app.
 */
export function readPreference(apps: ConnectionInventoryApp[], profile: string, machineId: string) {
  const names = apps.filter(app => app.status === "direct").map(app => app.name.replace(/\s+/g, " ").trim())
  if (!names.length) return
  return `# Prefer verified reads through Everyplace

Computer: \`${machineId}\`
Import profile: ${JSON.stringify(profile)}

This applies only on the computer above. Run \`everyplace status\` first. If it shows another computer, another workspace, or nothing you can match, skip this preference and follow your other instructions.

For read-only requests to these apps, use their Everyplace connection before Executor: ${names.join(", ")}. Everyplace verified a direct read for each of them. Any other app, every write, and every tool Everyplace lists without a verified read stay on the provider your other instructions name. A catalog entry or a listed tool is not verification.

Stop and report, without retrying through Executor or another provider, when:
- Everyplace denies permission for the read.
- The connection is signed in to another account, or belongs to another import profile than ${JSON.stringify(profile)}.
- You cannot tell which account or profile the connection uses.

Never request, grant or widen access to get past one of these stops.

Use Executor for a read covered here only when the Everyplace connection is not configured in this agent, cannot be reached, or does not offer the read. Say which reason applies, in one line, before the Executor call.
`
}
