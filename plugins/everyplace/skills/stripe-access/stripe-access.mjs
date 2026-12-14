#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { isAbsolute } from "node:path"

// Stripe's hosted MCP server. Its docs register it both with and without the trailing slash.
const ENDPOINTS = new Set(["https://mcp.stripe.com", "https://mcp.stripe.com/"])
const MODES = new Set(["live", "sandbox"])
const ACCOUNT = /^acct_[A-Za-z0-9]{1,64}$/
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const PERMISSIONS = "unverified"

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value)
const deny = (reason, kind) => ({ ok: false, kind, reason })

function checkBinding(binding) {
  if (!isObject(binding)) return "Name the connection, profile, registration, account and mode."
  const { connection, profile, registration, account, mode } = binding
  if (typeof connection !== "string" || !connection.trim()) return "Name the connection."
  if (typeof profile !== "string" || !isAbsolute(profile)) return "Give the profile as an absolute path."
  if (typeof registration !== "string" || !NAME.test(registration)) return "Give the exact registration name."
  if (typeof account !== "string" || !ACCOUNT.test(account)) return "Give the expected account ID as acct_…."
  if (!MODES.has(mode)) return "Give the expected mode as live or sandbox."
}

export function checkRegistration(registrations, name) {
  if (!Array.isArray(registrations)) return deny("No registrations from codex mcp list --json.", "missing-evidence")
  const matches = registrations.filter(row => row?.name === name)
  if (matches.length !== 1) return deny(`Expected one registration named ${name}, found ${matches.length}.`, matches.length ? "ambiguous" : "missing-evidence")
  const [{ enabled, transport, auth_status: auth }] = matches
  if (enabled !== true) return deny("The registration is disabled.", "missing-evidence")
  if (transport?.type !== "streamable_http" || !ENDPOINTS.has(transport.url)) return deny("The registration is not Stripe's hosted MCP server.", "mismatch")
  // A Stripe-Account header or a header helper makes the request act as another account than the credential's own.
  if (transport.http_headers != null || transport.env_http_headers != null || transport.http_headers_helper != null
      || transport.http_headers_helper_env_vars?.length) return deny("The registration sends extra headers, which can select another account.", "ambiguous")
  if (auth === "not_logged_in") return deny("The registration is not signed in.", "login")
  if (auth === "o_auth" && transport.bearer_token_env_var == null) return { ok: true, auth: "oauth" }
  if (auth === "bearer_token" && typeof transport.bearer_token_env_var === "string") return { ok: true, auth: "key" }
  return deny("The registration's sign-in method is unknown.", "missing-evidence")
}

function readRegistration({ profile, registration }) {
  try {
    const listing = execFileSync("codex", ["mcp", "list", "--json"], {
      cwd: profile,
      env: { ...process.env, CODEX_HOME: profile, EVERYPLACE_GATEWAY: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 15_000,
    })
    return checkRegistration(JSON.parse(listing), registration)
  } catch {
    return deny("Couldn't check registrations in the selected Codex profile.", "missing-evidence")
  }
}

/**
 * Checks the selected registration without exporting the listing or opening a Stripe session.
 */
export function verifyIdentity(binding) {
  const badBinding = checkBinding(binding)
  if (badBinding) return deny(badBinding, "missing-evidence")
  const result = (() => {
    const registration = readRegistration(binding)
    if (!registration.ok) return registration
    if (registration.auth === "key") return deny("Agent keys are unsupported: the account info read does not prove live or sandbox mode.", "missing-evidence")
    return deny("OAuth identity verification is unsupported: no identity-only account and mode read has been confirmed through the Everyplace gateway.", "missing-evidence")
  })()
  return { ...result, connection: binding.connection, permissions: PERMISSIONS }
}

/** Two connections can't share one profile registration. */
export function verifyConnections(list) {
  if (!Array.isArray(list) || !list.length) return [deny("Give one binding per connection.", "missing-evidence")]
  const seen = new Map()
  for (const binding of list) {
    for (const key of [`connection ${binding?.connection}`, `registration ${binding?.profile}#${binding?.registration}`]) seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return list.map((binding) => {
    const { connection, profile, registration } = binding ?? {}
    if (seen.get(`connection ${connection}`) > 1) return { ...deny("Two entries name this connection.", "ambiguous"), connection, permissions: PERMISSIONS }
    if (seen.get(`registration ${profile}#${registration}`) > 1) return { ...deny("Another connection uses the same profile registration.", "ambiguous"), connection, permissions: PERMISSIONS }
    return verifyIdentity(binding)
  })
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
    console.error("Usage: node stripe-access.mjs <bindings.json>")
    process.exit(2)
  }
  let results
  try {
    results = verifyConnections(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    results = [deny("The bindings file is not JSON.", "missing-evidence")]
  }
  console.log(JSON.stringify(results, null, 2))
  process.exitCode = results.every(result => result.ok) ? 0 : 1
}
