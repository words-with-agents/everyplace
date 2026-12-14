#!/usr/bin/env node
// Default-deny gate for restricted Finance transaction reads.
// Usage: node finance-reads.mjs <provider-metadata.json>
// The file holds the Finance tools' `search` items and `describe` items, metadata only. Exit 0 means the provider can enforce restricted reads.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const READ_TOOL = "search_transactions"
const MAX_DAYS = 31
const MAX_ROWS = 25
const REQUEST_KEYS = new Set(["profile", "account", "from", "to", "q", "category", "direction", "limit", "cursor"])
const RETURNED_FIELDS = ["date", "amount", "currency", "category"]
const WRITE_TOOL = /(?:^|[._"\]])(?:add|update|delete|remove|create|set|import|move|archive)_\w+/
const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Lists what the provider contract lacks to enforce a restricted read. Empty means restricted reads can be enabled. */
export function checkProvider(metadata) {
  const tools = (metadata?.items ?? []).map(item => ({ path: String(item.path ?? ""), signature: String(item.signature ?? item.input ?? "") }))
  const read = tools.find(tool => tool.path.endsWith(READ_TOOL) || tool.path.endsWith(`${READ_TOOL}"]`))
  if (!read) return [`no ${READ_TOOL} tool in the metadata`]
  const missing = []
  const writes = [...new Set(tools.filter(tool => WRITE_TOOL.test(tool.path)).map(tool => tool.path.match(/(\w+)"?\]?$/)?.[1]))]
  if (writes.length) missing.push(`a read-only grant: the same connection exposes ${writes.join(", ")}`)
  if (!/\baccount: string/.test(read.signature)) missing.push(`an account-bound grant: ${READ_TOOL} takes \`account\` as an optional filter and reads every visible account without it`)
  if (/\[key: string\]: unknown/.test(read.signature.split("Promise<")[0] ?? "")) missing.push(`a closed input schema: ${READ_TOOL} accepts undeclared keys`)
  if (!/fields\??:/.test(read.signature)) missing.push(`field selection: ${READ_TOOL} returns descriptions, counterparties and notes with no way to ask for less`)
  return missing
}

/** Turns a request into one bounded read, or refuses. Never widens the scope or picks another tool. */
export function planRead(optIn, missing, request) {
  if (optIn?.enabled !== true) return deny("Finance reads are off. Opt in with a profile and one account.")
  if (missing.length) return deny(`The provider can't enforce restricted reads yet. Missing: ${missing.join("; ")}`)
  if (typeof optIn.profile !== "string" || typeof optIn.account !== "string") return deny("The opt-in must name one profile and one account.")
  const extra = Object.keys(request ?? {}).filter(key => !REQUEST_KEYS.has(key))
  if (extra.length) return deny(`Unsupported filters: ${extra.join(", ")}`)
  if (request.profile !== optIn.profile) return deny(`Profile ${request.profile ?? "(none)"} is not the opted-in profile.`)
  if (request.account !== optIn.account) return deny("Name the opted-in account. Reads never span other accounts.")
  if (!DAY.test(request.from ?? "") || !DAY.test(request.to ?? "")) return deny("Give both from and to as YYYY-MM-DD.")
  const days = (Date.parse(request.to) - Date.parse(request.from)) / 86_400_000 + 1
  const maxDays = Math.min(optIn.maxDays ?? MAX_DAYS, MAX_DAYS)
  if (!(days >= 1 && days <= maxDays)) return deny(`The date range must run forward and cover at most ${maxDays} days.`)
  const maxRows = Math.min(optIn.maxRows ?? MAX_ROWS, MAX_ROWS)
  const limit = request.limit ?? maxRows
  if (!Number.isInteger(limit) || limit < 1 || limit > maxRows) return deny(`limit must be 1 to ${maxRows}.`)
  if (request.direction !== undefined && request.direction !== "in" && request.direction !== "out") return deny("direction must be in or out.")
  const input = { account: optIn.account, from: request.from, to: request.to, limit, scope: "me", fields: RETURNED_FIELDS }
  for (const key of ["q", "category", "direction", "cursor"]) if (request[key] !== undefined) input[key] = request[key]
  return { ok: true, tool: READ_TOOL, input }
}

/** Keeps only the fields a restricted read may return, and fails if a row comes from another account. */
export function minimize(rows, account) {
  return rows.map((row) => {
    if (row.account !== account) throw new Error("A row came from another account. Stop and report it.")
    return Object.fromEntries(RETURNED_FIELDS.map(key => [key, row[key]]))
  })
}

function deny(reason) {
  return { ok: false, reason }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]
  if (!file) {
    console.error("Usage: node finance-reads.mjs <provider-metadata.json>")
    process.exit(2)
  }
  const missing = checkProvider(JSON.parse(readFileSync(file, "utf8")))
  if (!missing.length) console.log("The provider can enforce restricted reads. Opt in to enable them.")
  else console.log(`Restricted Finance reads stay disabled. Missing:\n${missing.map(item => `- ${item}`).join("\n")}`)
  process.exit(missing.length ? 1 : 0)
}
