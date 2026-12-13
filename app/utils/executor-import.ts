import * as v from "valibot"
import { FILE_NAME, ImportProfile, MAX_BODY, SKILL_NAME } from "../../shared/item-rules.ts"
import { directServers } from "./connection-catalog.ts"

const slug = v.pipe(v.string(), v.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/))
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
    return { ...connection, body, detail: body ? "Direct MCP · Sign in again" : "Create a scoped connection in Executor" }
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

export function legacySkillUpdate(
  row: LibraryItem & { localFiles?: true | string },
  items: (LibraryItem & { id: string; version: number })[],
  profile?: string,
) {
  if (!profile || row.kind !== "skill" || typeof row.localFiles !== "string") return
  const old = items.find(item => item.kind === "skill" && item.source === sourcePrefix && item.name === row.name && item.body === row.body)
  if (old) return { id: old.id, version: old.version }
}

export function importStatus(row: LibraryItem & { localFiles?: true | string }, items: LibraryItem[]) {
  if (!row.body) return "Needs setup"
  if (row.kind === "connection") {
    const address = new URL(row.body).href
    if (items.some(item => item.kind === "connection" && new URL(item.body).href === address)) return "Saved"
  } else if (items.some(item => item.kind === row.kind && item.name === row.name && item.body === row.body && sidecarSource(item.source) === importSource(row))) {
    return "Saved"
  }
  if (items.some(item => item.kind === row.kind && item.name.toLowerCase() === row.name.toLowerCase())) return "Name in use"
  return "Available"
}

export class ImportProfileError extends Error {}

const accountState = v.picklist([
  "saved", "reconnect", "unavailable", "credentials_rejected", "forbidden", "upstream_unavailable", "check_failed",
])
const inventory = v.strictObject({
  profile: ImportProfile,
  apps: v.pipe(v.array(v.strictObject({ slug, accounts: v.array(accountState) })), v.minLength(1), v.maxLength(200)),
})

export function reviewInventory(input: unknown, workspaceName: string, items: LibraryItem[]) {
  const report = v.parse(inventory, input)
  if (report.profile !== workspaceName) throw new ImportProfileError("Choose the inventory for this workspace.")
  if (new Set(report.apps.map(app => app.slug)).size !== report.apps.length) throw new Error("Duplicate app")
  const apps = report.apps.map(app => {
    const body = directServers.get(app.slug)
    const saved = body && importStatus({ kind: "connection", name: app.slug, body }, items) === "Saved"
    return { ...app, setup: saved ? "Saved direct server matches slug" : body ? "Direct server option matches slug" : "Choose a server" }
  })
  const accounts = apps.flatMap(app => app.accounts)
  return { apps, accounts: accounts.length, attention: accounts.filter(state => state !== "saved").length }
}

export function reviewImport(input: unknown, origin = "", workspaceName?: string) {
  const values = v.parse(v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(200)), input)
  const destinations = new Set(values.map(value =>
    value && typeof value === "object" && "profile" in value ? value.profile : undefined))
  if (destinations.size > 1) throw new ImportProfileError("This file mixes destinations. Export one workspace at a time.")
  const [destination] = destinations
  const profile = v.parse(v.optional(ImportProfile), destination)
  if (profile && profile !== workspaceName) throw new ImportProfileError(`Open the ${profile} workspace and choose this file again.`)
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
