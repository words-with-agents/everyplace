import * as v from "valibot"
import { FILE_NAME, ImportProfile, MAX_BODY, SKILL_NAME } from "../../shared/item-rules.ts"
import { directServers } from "./connection-catalog.ts"
import { appSlug as slug, accountFields } from "../../shared/connection-inventory.ts"
const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64))
const recent = v.optional(v.boolean(), false)
const body = v.pipe(v.string(), v.maxLength(MAX_BODY), v.check(text => !!text.trim()))
const entry = v.variant("kind", [
  v.strictObject({ kind: v.literal("app"), name, recent, slug }),
  v.strictObject({
    kind: v.literal("scope"), name, recent, selfHosted: v.optional(v.boolean(), false),
    id: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/)),
    access: v.pipe(v.record(slug, v.picklist(["readOnly", "selected", "all"])), v.minEntries(1)),
  }),
  v.strictObject({
    kind: v.literal("skill"), name: v.pipe(name, v.regex(SKILL_NAME)), body,
    profile: v.optional(ImportProfile),
    localFiles: v.optional(v.union([v.literal(true), v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))])),
  }),
  v.strictObject({
    kind: v.literal("instruction"), name: v.pipe(name, v.regex(FILE_NAME), v.check(s => !s.includes(".."))), body,
  }),
])

export function executorOrigin(value: string) {
  if (!URL.canParse(value)) return ""
  const url = new URL(value)
  if (url.protocol !== "https:" || url.href !== url.origin + "/" || url.username || url.password) return ""
  return url.origin
}

function preview(item: v.InferOutput<typeof entry>, origin: string) {
  const { name } = item
  if (item.kind === "skill" || item.kind === "instruction") {
    const localFiles = item.kind === "skill" ? item.localFiles : undefined
    const detail = item.kind === "instruction" ? "Instruction" : localFiles ? "Skill · Local files required on every computer" : "Skill"
    return { kind: item.kind, name, body: item.body, recent: false, localFiles, detail }
  }

  const connection = { kind: "connection" as const, name, recent: item.recent }
  if (item.kind === "app") {
    const body = directServers.get(item.slug) ?? ""
    return { ...connection, body, detail: body ? "Direct connection · Sign in again" : "Create a scoped connection in Executor" }
  }
  const access = Object.entries(item.access).map(([app, permission]) => `${app} (${permission})`).join(", ")
  const host = item.selfHosted ? executorOrigin(origin) : "https://mcp.executor.sh"
  const body = host ? `${host}/mcp?connection=${item.id}` : ""
  return { ...connection, body, detail: `Via Executor · Access reported by file: ${access}` }
}

const sourcePrefix = "file:skillrc-local"
const sidecarSource = (source?: string) => source === sourcePrefix || source?.startsWith(`${sourcePrefix}:`) ? source : undefined
type LibraryItem = { kind: string; name: string; body: string; source?: string }

export function importSource(row: { localFiles?: true | string }) {
  return typeof row.localFiles === "string" ? `${sourcePrefix}:${row.localFiles}` : row.localFiles ? sourcePrefix : undefined
}

type LegacySkillItem = LibraryItem & { id: string; version: number }

export function legacySkillUpdate(
  row: LibraryItem & { localFiles?: true | string },
  items: readonly LegacySkillItem[] | Map<string, LegacySkillItem>,
  profile?: string,
) {
  if (!profile || row.kind !== "skill" || typeof row.localFiles !== "string") return
  const old = items instanceof Map
    ? items.get(row.name)
    : items.find(item => item.kind === "skill" && item.source === sourcePrefix && item.name === row.name && item.body === row.body)
  if (old && old.kind === "skill" && old.source === sourcePrefix && old.name === row.name && old.body === row.body) {
    return { id: old.id, version: old.version }
  }
}

export type ImportItemIndex = {
  connections: Set<string>
  names: Set<string>
  byName: Map<string, LibraryItem[]>
}

export function addImportItem(index: ImportItemIndex, item: LibraryItem) {
  index.names.add(`${item.kind}\0${item.name.toLowerCase()}`)
  if (item.kind === "connection") {
    if (URL.canParse(item.body)) index.connections.add(new URL(item.body).href)
    return
  }
  const key = `${item.kind}\0${item.name}`
  const existing = index.byName.get(key)
  if (existing) existing.push(item)
  else index.byName.set(key, [item])
}

export function indexImportItems(items: readonly LibraryItem[]): ImportItemIndex {
  const index: ImportItemIndex = { connections: new Set(), names: new Set(), byName: new Map() }
  for (const item of items) addImportItem(index, item)
  return index
}

function isSavedInIndex(
  row: LibraryItem & { localFiles?: true | string },
  address: string | undefined,
  expectedSource: string | undefined,
  index: ImportItemIndex,
) {
  if (row.kind === "connection") return address !== undefined && index.connections.has(address)
  const matches = index.byName.get(`${row.kind}\0${row.name}`)
  return matches?.some(item => item.body === row.body && sidecarSource(item.source) === expectedSource) ?? false
}

export function importStatus(
  row: LibraryItem & { localFiles?: true | string; normalizedHref?: string },
  items: LibraryItem[] | ImportItemIndex,
  extra?: ImportItemIndex,
) {
  if (!row.body) return "Needs setup"
  if (Array.isArray(items)) {
    if (row.kind === "connection") {
      const address = row.normalizedHref ?? new URL(row.body).href
      if (items.some(item => item.kind === "connection" && new URL(item.body).href === address)) return "Saved"
    } else if (items.some(item => item.kind === row.kind && item.name === row.name && item.body === row.body && sidecarSource(item.source) === importSource(row))) {
      return "Saved"
    }
    if (items.some(item => item.kind === row.kind && item.name.toLowerCase() === row.name.toLowerCase())) return "Name in use"
    return "Available"
  }
  const address = row.kind === "connection" ? (row.normalizedHref ?? new URL(row.body).href) : undefined
  const expectedSource = row.kind === "connection" ? undefined : importSource(row)
  if (isSavedInIndex(row, address, expectedSource, items) || (extra && isSavedInIndex(row, address, expectedSource, extra))) return "Saved"
  const nameKey = `${row.kind}\0${row.name.toLowerCase()}`
  if (items.names.has(nameKey) || extra?.names.has(nameKey)) return "Name in use"
  return "Available"
}

export class ImportProfileError extends Error {}

const inventory = v.strictObject({
  profile: ImportProfile,
  apps: v.pipe(v.array(v.strictObject(accountFields)), v.maxLength(200)),
})

export function reviewInventory(input: unknown, workspaceName: string, items: LibraryItem[]) {
  const report = v.parse(inventory, input)
  if (report.profile !== workspaceName) throw new ImportProfileError("Choose the inventory for this profile.")
  if (new Set(report.apps.map(app => app.slug)).size !== report.apps.length) throw new Error("Duplicate app")
  const index = indexImportItems(items)
  const apps = report.apps.map(app => {
    const body = directServers.get(app.slug)
    const saved = body && importStatus({ kind: "connection", name: app.slug, body }, index) === "Saved"
    return { ...app, setup: saved ? "Saved direct server matches slug" : body ? "Direct server option matches slug" : "Choose a server" }
  })
  const accounts = apps.flatMap(app => app.accounts)
  return { apps, accounts: accounts.length, attention: accounts.filter(state => state !== "saved").length }
}

export function reviewImport(input: unknown, origin = "", workspaceName?: string) {
  const values = v.parse(v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(200)), input)
  const destinations = new Set(values.map(value =>
    value && typeof value === "object" && "profile" in value ? value.profile : undefined))
  if (destinations.size > 1) throw new ImportProfileError("This file mixes destinations. Export one profile at a time.")
  const [destination] = destinations
  const profile = v.parse(v.optional(ImportProfile), destination)
  if (profile && profile !== workspaceName) throw new ImportProfileError(`Open the profile with Executor profile ${profile} and choose this file again.`)
  const skipped: number[] = []
  const rows = []
  let selfHosted = false
  for (const [index, value] of values.entries()) {
    const result = v.safeParse(entry, value)
    if (!result.success) {
      skipped.push(index + 1)
      continue
    }
    const item = result.output
    if (item.kind === "scope" && item.selfHosted) selfHosted = true
    rows.push(preview(item, origin))
  }
  const names = new Set<string>()
  const addresses = new Set<string>()
  for (const row of rows) {
    const key = row.kind + ":" + row.name.toLowerCase()
    if (names.has(key) || (row.kind === "connection" && addresses.has(row.body))) throw new Error("Duplicate import entry")
    names.add(key)
    if (row.kind === "connection" && row.body) addresses.add(row.body)
  }
  rows.sort((a, b) => Number(b.recent) - Number(a.recent))
  return { rows, skipped, selfHosted, profile }
}

export function executorImport(input: unknown, origin = "", workspaceName?: string) {
  const { rows, skipped } = reviewImport(input, origin, workspaceName)
  if (skipped.length) throw new Error("Invalid import entry")
  return rows
}
