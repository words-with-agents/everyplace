#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs"

export const READ_TOOL = "search_transactions"
const MAX_DAYS = 31
const MAX_ROWS = 25
const REQUEST_KEYS = new Set(["profile", "account", "from", "to", "q", "category", "direction", "limit", "cursor"])
const RETURNED_FIELDS = ["date", "amount", "currency", "category"]
const FINANCE = 'tools["personal-finance"].'

/** Tool signatures describe inputs. Only the provider can attest to the credential's permissions. */
export function checkProvider(metadata) {
  const tools = metadata.items
  const read = tools.find(item => item.path === FINANCE + READ_TOOL && typeof item.signature === "string")
  if (!read) return [`no ${READ_TOOL} signature from describe for Personal Finance`]
  const input = read.signature.split("Promise<")[0]
  const writes = tools.filter(item => [FINANCE + "update_transaction", FINANCE + "add_transactions"].includes(item.path))
  const missing = [
    writes.length
      ? `a read-only grant: the catalog lists ${[...new Set(writes.map(item => item.path.slice(FINANCE.length)))].join(", ")}`
      : "a read-only grant: a tool list cannot establish the credential's permissions",
    /\baccount\?:/.test(input)
      ? "an account-bound grant: the account filter is optional"
      : "an account-bound grant: a required filter cannot establish the credential's scope",
  ]
  if (input.includes("[key: string]: unknown")) missing.push("a closed input schema: the signature allows undeclared keys")
  if (!/\bfields\??:/.test(input)) missing.push("field selection: the input offers no way to request fewer fields")
  return missing
}

function calendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
}

/** Turns a request into one bounded read, or refuses. Never widens the scope or picks another tool. */
export function planRead(optIn, missing, request) {
  if (optIn?.enabled !== true) return deny("Finance reads are off. Opt in with a profile and one account.")
  if (missing.length) return deny(`The provider can't enforce restricted reads yet. Missing: ${missing.join("; ")}`)
  if (![optIn.profile, optIn.account].every(value => typeof value === "string" && value.trim())) return deny("The opt-in must name one profile and one account.")
  const extra = Object.keys(request ?? {}).filter(key => !REQUEST_KEYS.has(key))
  if (extra.length) return deny(`Unsupported filters: ${extra.join(", ")}`)
  if (request.profile !== optIn.profile) return deny(`Profile ${request.profile ?? "(none)"} is not the opted-in profile.`)
  if (request.account !== optIn.account) return deny("Name the opted-in account. Reads never span other accounts.")
  if (!calendarDate(request.from) || !calendarDate(request.to)) return deny("Give both from and to as YYYY-MM-DD.")
  const days = (Date.parse(request.to) - Date.parse(request.from)) / 86_400_000 + 1
  const maxDays = Math.min(optIn.maxDays ?? MAX_DAYS, MAX_DAYS)
  if (!(days >= 1 && days <= maxDays)) return deny(`The date range must run forward and cover at most ${maxDays} days.`)
  const maxRows = Math.min(optIn.maxRows ?? MAX_ROWS, MAX_ROWS)
  const limit = request.limit ?? maxRows
  if (!Number.isInteger(limit) || limit < 1 || limit > maxRows) return deny(`limit must be 1 to ${maxRows}.`)
  if (request.direction !== undefined && request.direction !== "in" && request.direction !== "out") return deny("direction must be in or out.")
  const input = { account: optIn.account, from: request.from, to: request.to, limit, scope: "me", fields: RETURNED_FIELDS }
  for (const key of ["q", "category", "direction", "cursor"]) {
    if (request[key] === undefined) continue
    if (typeof request[key] !== "string" || !request[key].trim()) return deny(`${key} must be non-empty text.`)
    if (key === "q" && request.q.length > 200) return deny("q must be at most 200 characters.")
    input[key] = request[key]
  }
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

function isEntryPoint() {
  if (import.meta.main !== undefined) return import.meta.main
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === import.meta.filename
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  const file = process.argv[2]
  if (!file) {
    console.error("Usage: node finance-reads.mjs <provider-metadata.json>")
    process.exit(2)
  }
  const missing = checkProvider(JSON.parse(readFileSync(file, "utf8")))
  console.log(`Restricted Finance reads stay disabled. Missing:\n${missing.map(item => `- ${item}`).join("\n")}`)
  process.exitCode = 1
}
