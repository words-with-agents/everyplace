#!/usr/bin/env node
// Fail-closed checks for the posthog-events skill. Each command reads JSON on stdin,
// prints one JSON line and exits 1 on the first problem.
//   node check.mjs connection <server>   < everyplace connections check --json
//   node check.mjs project <id> <name>   < project-get --json result text
//   node check.mjs query                 < exec input { command, context }
import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const MAX_DAYS = 90
export const MAX_SERIES = 5
const QUERY_KEYS = new Set(["kind", "series", "dateRange", "interval", "filterTestAccounts"])
const SERIES_KEYS = new Set(["kind", "event", "math"])
const INTERVALS = new Set(["day", "week", "month"])
const MATH = new Set(["dau"])

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value)
const fail = reason => ({ ok: false, reason })

export function checkConnection(report, server) {
  if (typeof server !== "string" || !server.trim() || server === "[hidden]") return fail("Name the PostHog server registration.")
  const rows = isObject(report) && Array.isArray(report.connections) ? report.connections : null
  if (!rows) return fail("Not an everyplace connections check --json report.")
  const matches = rows.filter(row => row?.server === server)
  if (matches.length !== 1) return fail(`Expected one registration named ${server}, found ${matches.length}.`)
  const [row] = matches
  if (row.executor !== false) return fail("The registration goes through Executor.")
  if (row.status !== "discovered") return fail(`The registration is ${row.status}.`)
  if (row.auth !== "oAuth") return fail(`The registration's auth is ${row.auth}.`)
  return { ok: true, server }
}

export function checkProject(result, id, name) {
  const expectedId = Number(id)
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(expectedId) || typeof name !== "string" || !name.trim()) return fail("Give the expected project id and name.")
  if (!isObject(result) || !Number.isSafeInteger(result.id) || typeof result.name !== "string") return fail("The result is not a project.")
  if (result.id !== expectedId) return fail(`The active project is ${result.id}, not ${expectedId}.`)
  if (result.name !== name) return fail(`Project ${expectedId} is named ${JSON.stringify(result.name)}, not ${JSON.stringify(name)}.`)
  // Only id and name leave this function; project-get also returns the project token.
  return { ok: true, project: { id: result.id, name: result.name } }
}

export function checkQuery(input) {
  if (!isObject(input)) return fail("Pass the exec input object.")
  const extra = Object.keys(input).filter(key => !["command", "context"].includes(key))
  if (extra.length) return fail(`Unexpected exec fields: ${extra.join(", ")}.`)
  if (typeof input.context !== "string" || !input.context.trim()) return fail("Give exec a context.")
  const match = typeof input.command === "string" && /^call --json query-trends (\{[\s\S]*\})$/.exec(input.command)
  if (!match) return fail("Only `call --json query-trends {...}` is allowed.")
  let query
  try {
    query = JSON.parse(match[1])
  } catch {
    return fail("The query-trends arguments are not JSON.")
  }
  if (!isObject(query)) return fail("The query-trends arguments must be an object.")
  const unknown = Object.keys(query).filter(key => !QUERY_KEYS.has(key))
  if (unknown.length) return fail(`Not allowed in a bounded count: ${unknown.join(", ")}.`)
  if (query.kind !== undefined && query.kind !== "TrendsQuery") return fail("kind must be TrendsQuery.")
  if (query.interval !== undefined && !INTERVALS.has(query.interval)) return fail("interval must be day, week or month.")
  if (query.filterTestAccounts !== undefined && typeof query.filterTestAccounts !== "boolean") return fail("filterTestAccounts must be a boolean.")
  const { series, dateRange } = query
  if (!Array.isArray(series) || series.length < 1 || series.length > MAX_SERIES) return fail(`Use 1 to ${MAX_SERIES} series.`)
  for (const node of series) {
    if (!isObject(node) || Object.keys(node).some(key => !SERIES_KEYS.has(key))) return fail("Each series is { kind, event, math? }.")
    if (node.kind !== "EventsNode") return fail("Each series must be an EventsNode.")
    if (typeof node.event !== "string" || !node.event.trim() || node.event.length > 200) return fail("Each series names one event.")
    if (node.math !== undefined && !MATH.has(node.math)) return fail("math must be omitted (total count) or dau.")
  }
  if (!isObject(dateRange) || Object.keys(dateRange).some(key => key !== "date_from")) return fail("dateRange must be { date_from: \"-<n>d\" }.")
  const days = typeof dateRange.date_from === "string" && /^-([1-9]\d*)d$/.exec(dateRange.date_from)
  if (!days || Number(days[1]) > MAX_DAYS) return fail(`date_from must be -1d to -${MAX_DAYS}d.`)
  return { ok: true, events: series.map(node => node.event), days: Number(days[1]) }
}

async function main([command, ...args]) {
  const checks = { connection: checkConnection, project: checkProject, query: checkQuery }
  if (!Object.hasOwn(checks, command)) return fail("Usage: check.mjs connection <server> | project <id> <name> | query")
  let input
  try {
    input = JSON.parse(await new Response(process.stdin).text())
  } catch {
    return fail("stdin is not JSON.")
  }
  return checks[command](input, ...args)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await main(process.argv.slice(2))
  console.log(JSON.stringify(result))
  process.exitCode = result.ok ? 0 : 1
}
