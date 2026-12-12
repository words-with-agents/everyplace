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
    kind: v.literal("scope"), name, recent,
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

function preview(item: v.InferOutput<typeof entry>) {
  const { name } = item
  if (item.kind === "skill" || item.kind === "instruction") {
    const localFiles = item.kind === "skill" ? item.localFiles : undefined
    const detail = item.kind === "instruction" ? "Instruction" : localFiles ? "Skill · Local files required on every computer" : "Skill"
    const profile = item.kind === "skill" ? item.profile : undefined
    return { kind: item.kind, name, body: item.body, recent: false, localFiles, detail, ...(profile && { profile }) }
  }

  const connection = { kind: "connection" as const, name, recent: item.recent }
  if (item.kind === "app") {
    const body = directServers.get(item.slug) ?? ""
    return { ...connection, body, detail: body ? "Direct MCP · Sign in again" : "Create a scoped connection in Executor" }
  }
  const access = Object.entries(item.access).map(([app, permission]) => `${app} (${permission})`).join(", ")
  return { ...connection, body: `https://mcp.executor.sh/mcp?connection=${item.id}`, detail: `Via Executor · Access reported by file: ${access}` }
}

const sourcePrefix = "file:skillrc-local"
const sidecarSource = (source?: string) => source === sourcePrefix || source?.startsWith(`${sourcePrefix}:`) ? source : undefined
type LibraryItem = { kind: string; name: string; body: string; source?: string }

export function importSource(row: { localFiles?: true | string }) {
  return typeof row.localFiles === "string" ? `${sourcePrefix}:${row.localFiles}` : row.localFiles ? sourcePrefix : undefined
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

export function executorImport(input: unknown, workspaceName?: string) {
  const rows = v.parse(v.pipe(v.array(entry), v.minLength(1), v.maxLength(200)), input).map(preview)
  const profiles = new Set(rows.map(row => "profile" in row ? row.profile : undefined))
  if (profiles.size > 1) throw new ImportProfileError("This file mixes destinations. Export one workspace at a time.")
  const [profile] = profiles
  if (profile && profile !== workspaceName) throw new ImportProfileError(`Open the ${profile} workspace and choose this file again.`)
  const names = new Set<string>()
  const addresses = new Set<string>()
  for (const row of rows) {
    const key = row.kind + ":" + row.name.toLowerCase()
    if (names.has(key) || (row.kind === "connection" && addresses.has(row.body))) throw new Error("Duplicate import entry")
    names.add(key)
    if (row.kind === "connection" && row.body) addresses.add(row.body)
  }
  return rows.sort((a, b) => Number(b.recent) - Number(a.recent))
}
