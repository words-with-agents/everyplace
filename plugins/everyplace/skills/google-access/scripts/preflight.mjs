#!/usr/bin/env node
// Checks whether one Codex profile can read Gmail and Google Calendar through Google's hosted MCP servers.
// Contracts from developers.google.com/workspace (configure-mcp-servers, gmail and calendar MCP references), December 2026:
// tools/list answers without sign-in, so listed tools prove nothing about OAuth, scopes or the agent client setting.
// Only a tools/call through `everyplace gateway` shows readiness. The probe's result is discarded and never printed.
// Usage: node preflight.mjs --codex-home <absolute profile> [--gmail <server>] [--calendar <server>]

import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { isAbsolute } from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"
import { parseArgs, promisify } from "node:util"

const googleScopes = (...names) => names.map(name => `https://www.googleapis.com/auth/${name}`)

export const PRODUCTS = {
  gmail: {
    origin: "https://gmailmcp.googleapis.com",
    probe: { tool: "list_labels", input: {} },
    scopes: [...googleScopes("gmail.labels", "gmail.labels.readonly", "gmail.metadata", "gmail.modify", "gmail.readonly"), "https://mail.google.com/"],
  },
  calendar: {
    origin: "https://calendarmcp.googleapis.com",
    probe: { tool: "list_calendars", input: { pageSize: 1 } },
    // Any one of these lets list_calendars run. list_events needs calendar, calendar.readonly or calendar.events(.readonly).
    scopes: googleScopes("calendar", "calendar.readonly", "calendar.calendarlist", "calendar.calendarlist.readonly"),
  },
}
const ENDPOINTS = ["/mcp/v1", "/mcp/v1self"]
const SERVER_NAME = /^[a-z0-9_-]{1,64}$/i

// Google lists these causes for a rejected tools/call. The gateway hides the HTTP status, so the preflight cannot tell them apart.
export const REJECTION_CAUSES = [
  "sign-in did not finish or the token expired",
  "the granted scopes do not cover the probe tool",
  "the MCP service or the product API is disabled in the OAuth client's Google Cloud project",
  "the OAuth client does not have Use this client for an AI-powered agent selected",
]

const NEXT = {
  registration_missing: "Ask the user to register the Google MCP server in this profile. Do not register it yourself.",
  registration_ambiguous: "Ask the user which registration to check and pass it with --gmail or --calendar.",
  registration_mismatch: "The named server does not point at Google's hosted endpoint. Ask the user which registration is the Google one.",
  disabled: "The registration is disabled in this profile. Ask the user whether to enable it.",
  oauth_required: "Ask the user to sign in for this server in the selected profile. Google offers no dynamic client registration, so sign-in needs a static OAuth client the user created.",
  auth_unverified: "Codex reports no OAuth sign-in or token for this registration. Ask the user how it should authenticate.",
  tool_unavailable: "The gateway could not offer the probe read: the server is not connected, failed to list tools, or does not list it as read-only. Stop and report.",
  unreachable: "The gateway could not complete the check. Check Codex and the selected profile, then report.",
  call_rejected: "Google rejected the probe read. Report the possible causes to the user; this check cannot tell which one applies. Do not retry or change settings.",
  call_inconclusive: "The gateway found the tool but could not complete the probe. Check the selected profile and its connections, and report the possible Google causes without assuming any applies. Do not retry or change settings.",
}

export const endpoint = url => {
  if (typeof url !== "string" || !URL.canParse(url)) return null
  const parsed = new URL(url)
  if (parsed.search || parsed.hash || parsed.username || parsed.password) return null
  const product = Object.keys(PRODUCTS).find(name => PRODUCTS[name].origin === parsed.origin)
  return product && ENDPOINTS.includes(parsed.pathname.replace(/\/$/, "")) ? { product, url: parsed.origin + parsed.pathname.replace(/\/$/, "") } : null
}

const state = (name, fields = {}) => ({ state: name, ...fields, ...(NEXT[name] ? { next: NEXT[name] } : {}) })

// Picks the registration for one product from `codex mcp list --json`. Reads configuration only.
export function registration(product, servers, chosen) {
  const rows = Array.isArray(servers) ? servers : []
  if (chosen !== undefined) {
    const named = rows.filter(row => row?.name === chosen)
    if (named.length !== 1) return state("registration_missing", { server: chosen })
    const target = endpoint(named[0].transport?.url)
    if (target?.product !== product) return state("registration_mismatch", { server: chosen })
    return registered(named[0], target)
  }
  const matches = rows.flatMap(row => {
    const target = endpoint(row?.transport?.url)
    return target?.product === product ? [{ row, target }] : []
  })
  if (!matches.length) return state("registration_missing")
  if (matches.length > 1) return state("registration_ambiguous", { servers: matches.map(({ row }) => String(row.name)) })
  return registered(matches[0].row, matches[0].target)
}

function registered(row, target) {
  const base = { server: row.name, endpoint: target.url }
  if (typeof row.name !== "string" || !SERVER_NAME.test(row.name)) return state("registration_mismatch", base)
  if (row.enabled === false) return state("disabled", base)
  if (row.auth_status === "not_logged_in") return state("oauth_required", base)
  if (!["o_auth", "bearer_token"].includes(row.auth_status)) return state("auth_unverified", base)
  return state("signed_in", { ...base, auth: row.auth_status === "o_auth" ? "oauth" : "bearer-token" })
}

const GATEWAY_FAILED = /^Read 1 failed\./
const GATEWAY_WITHHELD = "Stopped before returning potentially sensitive data."
const GATEWAY_MISSING = /^Tool unavailable\./
const GATEWAY_INCONCLUSIVE = "Could not complete the read. Check the selected Codex profile and its connections."

// Reduces one gateway `call` reply to an outcome. Never returns any of the tool's content.
export function probeOutcome(product, reply) {
  const { tool } = PRODUCTS[product].probe
  const proves = { tool, scopesAnyOf: PRODUCTS[product].scopes }
  const result = reply?.result
  if (!result || reply.error) return state("unreachable")
  const [block] = Array.isArray(result.content) ? result.content : []
  const message = block?.type === "text" && typeof block.text === "string" ? block.text : ""
  if (!result.isError) return state("ready", { proves })
  if (message === GATEWAY_WITHHELD) return state("ready", { proves, resultWithheld: true })
  if (GATEWAY_FAILED.test(message)) return state("call_rejected", { possibleCauses: REJECTION_CAUSES })
  if (GATEWAY_MISSING.test(message)) return state("tool_unavailable")
  if (message === GATEWAY_INCONCLUSIVE) return state("call_inconclusive", { possibleCauses: REJECTION_CAUSES })
  return state("unreachable")
}

async function listRegistrations(env) {
  const { stdout } = await promisify(execFile)("codex", ["mcp", "list", "--json"], { env, cwd: env.CODEX_HOME, timeout: 15_000 })
  return JSON.parse(stdout)
}

// Speaks MCP over stdio to `everyplace gateway`, which grants only the probe reads.
async function gatewayCalls(env, home, paths, requests) {
  const child = spawn("everyplace", ["gateway", "--codex-home", home, ...paths.flatMap(path => ["--allow", path])], {
    env, stdio: ["pipe", "pipe", "ignore"], timeout: 150_000, killSignal: "SIGKILL",
  })
  const exited = once(child, "exit").catch(() => {})
  child.stdin.on("error", () => child.kill())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
  async function request(method, params) {
    send({ id: ++id, method, params })
    while (true) {
      const line = await lines.next()
      if (line.done) return null
      let message
      try { message = JSON.parse(line.value) } catch { continue }
      if (message.id === id) return message
    }
  }
  try {
    await once(child, "spawn")
    const init = await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "google-access-preflight", version: "1.0.0" } })
    if (!init?.result) return null
    send({ method: "notifications/initialized" })
    const replies = []
    for (const [name, args] of requests) replies.push(await request("tools/call", { name, arguments: args }))
    return replies
  } catch {
    return null
  } finally {
    child.stdin.end()
    await exited
  }
}

function listed(reply) {
  const [block] = reply?.result?.content ?? []
  try {
    const rows = JSON.parse(block.text)
    return new Set(rows.map(row => row.path))
  } catch {
    return null
  }
}

export async function preflight({ home, gmail, calendar }, { env = process.env, list = listRegistrations, gateway = gatewayCalls } = {}) {
  const profile = { ...env, CODEX_HOME: home }
  let servers
  try {
    servers = await list(profile)
  } catch {
    return { ok: false, reason: "codex_unavailable", message: "Cannot read this profile's MCP registrations. Check Codex and the profile path." }
  }
  const products = { gmail: registration("gmail", servers, gmail), calendar: registration("calendar", servers, calendar) }
  const probes = Object.entries(products).filter(([, row]) => row.state === "signed_in")
    .map(([product, row]) => ({ product, path: `${row.server}.${PRODUCTS[product].probe.tool}`, input: PRODUCTS[product].probe.input }))
  if (probes.length) {
    const replies = await gateway(profile, home, probes.map(probe => probe.path), [
      ["search", {}], ...probes.map(probe => ["call", { path: probe.path, input: probe.input }]),
    ])
    const offered = replies && listed(replies[0])
    for (const [index, { product, path }] of probes.entries()) {
      const { server, endpoint: url, auth } = products[product]
      const outcome = !offered ? state("unreachable")
        : !offered.has(path) ? state("tool_unavailable")
        : probeOutcome(product, replies[index + 1])
      products[product] = { server, endpoint: url, auth, ...outcome }
    }
  }
  return {
    ok: Object.values(products).every(row => row.state === "ready"),
    note: "Google answers tools/list without sign-in. Only the probe read shows readiness, and only for the scopes listed under proves.",
    products,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let values
  try {
    ({ values } = parseArgs({ options: { "codex-home": { type: "string" }, gmail: { type: "string" }, calendar: { type: "string" } } }))
  } catch {
    values = {}
  }
  const home = values["codex-home"]
  if (!home || !isAbsolute(home) || [values.gmail, values.calendar].some(name => name !== undefined && !SERVER_NAME.test(name))) {
    console.error("Usage: node preflight.mjs --codex-home <absolute profile> [--gmail <server>] [--calendar <server>]")
    process.exit(2)
  }
  const report = await preflight({ home, gmail: values.gmail, calendar: values.calendar })
  console.log(JSON.stringify(report, null, 2))
  process.exit(report.ok ? 0 : 1)
}
