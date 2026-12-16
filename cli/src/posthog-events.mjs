import { isAbsolute } from "node:path"
import { configuredMcpServers, withCodexMcp } from "./connections.mjs"

const endpoint = "https://mcp.posthog.com/mcp"
const origin = new URL(endpoint).origin
const MAX_DAYS = 90
const MAX_SERIES = 5
const QUERY_KEYS = new Set(["kind", "series", "dateRange", "interval", "filterTestAccounts"])
const SERIES_KEYS = new Set(["kind", "event", "math"])
const INTERVALS = new Set(["day", "week", "month"])
const MATH = new Set(["dau"])

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value)
const fail = reason => ({ ok: false, reason })

function expectedProject(id, name) {
  return typeof id === "string" && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))
    && typeof name === "string" && Boolean(name.trim())
}

function projectMatches(result, id, name) {
  return isObject(result) && result.id === Number(id) && result.name === name
}

export function checkQuery(input) {
  if (!isObject(input)) return fail("Pass the exec input object.")
  const extra = Object.keys(input).filter(key => !["command", "context"].includes(key))
  if (extra.length) return fail("Unexpected exec fields.")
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
  if (unknown.length) return fail("Unexpected fields in a bounded count.")
  if (query.kind !== undefined && query.kind !== "TrendsQuery") return fail("kind must be TrendsQuery.")
  if (!INTERVALS.has(query.interval)) return fail("interval must be day, week or month.")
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
  return { ok: true, query, days: Number(days[1]) }
}

export const projectGet = { command: "call --json project-get {}", context: "Verify the active project for an event count" }
export const projectCheck = { ...projectGet, context: "Verify the signed-in PostHog project" }

function jsonResult(result) {
  if (!isObject(result) || result.isError) return null
  if (result.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent
  const [block] = Array.isArray(result.content) ? result.content : []
  if (result.content?.length !== 1 || block?.type !== "text" || typeof block.text !== "string") return null
  try { return JSON.parse(block.text) } catch { return null }
}

function countSeries(result, series) {
  const rows = Array.isArray(result) ? result : result?.results
  if (!Array.isArray(rows) || rows.length !== series.length) return null
  const counts = []
  for (const [index, row] of rows.entries()) {
    if (!Array.isArray(row?.days) || !Array.isArray(row.data) || row.days.length !== row.data.length
        || !row.days.every(day => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day))
        || !row.data.every(count => Number.isSafeInteger(count) && count >= 0)) return null
    const { event, math } = series[index]
    counts.push({ event, math: math ?? "total", buckets: row.days.map((date, offset) => ({ date, count: row.data[offset] })) })
  }
  return counts
}

function pinnedEndpoint(configured) {
  const [server] = configured
  if (configured.length !== 1 || server.enabled !== true || server.transport?.type !== "streamable_http") return null
  const { url } = server.transport
  return url === endpoint || url === `${endpoint}?readonly=true` ? url : null
}

// Returns null for a usable runtime, "signed-out" when Codex reports no PostHog login, and "unsafe" otherwise.
function runtimeProblem(matches, url) {
  const [live] = matches
  if (matches.length !== 1 || live.pluginId != null || live.httpOrigin !== origin
      || (live.httpUrl ?? endpoint) !== url) return "unsafe"
  if (live.authStatus === "notLoggedIn") return "signed-out"
  if (live.runtimeStatus !== "connected" || live.authStatus !== "oAuth" || live.toolsError
      || !Object.hasOwn(live.tools ?? {}, "exec")) return "unsafe"
  return null
}

async function withPinnedRuntime(env, cwd, server, { list, connect }, onRegistration, use) {
  const configured = (await list(env, cwd)).filter(row => row.name === server)
  const url = pinnedEndpoint(configured)
  if (!url) return onRegistration
  const overrides = ["-c", `mcp_servers.${server}.url=${JSON.stringify(url)}`]
  return connect(env, cwd, (servers, invoke) => {
    const matches = servers.filter(row => row.name === server)
    return use(matches, runtimeProblem(matches, url), invoke)
  }, { overrides, waitFor: server })
}

async function readEvents(env, cwd, server, id, name, input, deps) {
  const checked = checkQuery(input)
  if (!checked.ok) return checked
  const { query, days } = checked
  try {
    return await withPinnedRuntime(env, cwd, server, deps,
      fail("Expected one enabled registration at the hosted PostHog MCP URL."), async ([live], problem, invoke) => {
        if (problem) return fail("The selected runtime did not discover a direct PostHog OAuth connection with exec.")
        const activeProject = async () => projectMatches(jsonResult(await invoke(live, "exec", projectGet)), id, name)
        if (!await activeProject()) return fail("Could not verify the active PostHog project before the query.")
        const result = await invoke(live, "exec", {
          command: `call --json query-trends ${JSON.stringify(query)}`, context: input.context,
        })
        if (!await activeProject()) return fail("Could not reverify the active PostHog project; counts discarded.")
        if (result?.isError && /permission|scope/i.test(result.content?.[0]?.text)) {
          return fail("PostHog rejected query-trends. Check the query permissions for this connection.")
        }
        const counts = countSeries(jsonResult(result), query.series)
        if (!counts) return fail("PostHog did not return recognizable Trends counts.")
        return { ok: true, project: { id: Number(id), name }, days, interval: query.interval, filterTestAccounts: query.filterTestAccounts, counts }
      })
  } catch {
    return fail("Could not complete the checked PostHog read. Check Codex and the selected Codex home.")
  }
}

const refuse = (code, reason) => ({ ok: false, code, reason })

// Identity only: one project-get in the pinned runtime. No query, project switch or login.
async function checkIdentity(env, cwd, server, id, name, deps) {
  try {
    return await withPinnedRuntime(env, cwd, server, deps,
      refuse("unregistered", "Expected one enabled registration at the hosted PostHog MCP URL."), async ([live], problem, invoke) => {
        if (problem === "signed-out") return refuse("signed-out", "This Codex home is not signed in to PostHog. Sign in from Codex in this Codex home, then check again.")
        if (problem) return refuse("unsafe-runtime", "The selected runtime did not discover a direct PostHog OAuth connection with exec.")
        const active = jsonResult(await invoke(live, "exec", projectCheck))
        if (projectMatches(active, id, name)) return { ok: true, check: "identity", project: { id: Number(id), name } }
        if (isObject(active) && Number.isSafeInteger(active.id) && typeof active.name === "string") {
          return refuse("project-mismatch", "The signed-in PostHog project is not the expected project.")
        }
        return refuse("unverified", "PostHog did not return a recognizable active project.")
      })
  } catch {
    return refuse("unavailable", "Could not complete the PostHog identity check. Check Codex and the selected Codex home.")
  }
}

export async function posthogEvents(argv, {
  env, input, log, list = configuredMcpServers, connect = withCodexMcp,
}) {
  const check = argv[0] === "--check"
  const [server, id, name, ...extra] = check ? argv.slice(1) : argv
  const result = await (async () => {
    if (extra.length || typeof server !== "string" || !/^[A-Za-z0-9_-]+$/.test(server) || !expectedProject(id, name)) {
      return fail("Run everyplace posthog-events [--check] <server> <project-id> <project-name>, with an exec input on stdin unless --check.")
    }
    if (!isAbsolute(env.CODEX_HOME ?? "")) return fail("Set CODEX_HOME to the absolute path of the selected Codex home.")
    if (check) return checkIdentity(env, process.cwd(), server, id, name, { list, connect })
    let request
    try { request = JSON.parse(await new Response(input).text()) } catch { return fail("stdin is not JSON.") }
    return readEvents(env, process.cwd(), server, id, name, request, { list, connect })
  })()
  log(JSON.stringify(result))
  return result.ok ? 0 : 1
}
