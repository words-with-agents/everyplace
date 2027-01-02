import { readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { parse as parseToml } from "smol-toml"

// Stripe's hosted MCP server. Its docs register it both with and without the trailing slash.
const ENDPOINTS = new Set(["https://mcp.stripe.com", "https://mcp.stripe.com/"])
const MODES = new Set(["live", "sandbox"])
const ACCOUNT = /^acct_[A-Za-z0-9]{1,64}$/
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const PERMISSIONS = "unverified"

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value)
const deny = (reason, kind) => ({ ok: false, kind, reason })

function checkBinding(binding) {
  if (!isObject(binding)) return "Name the connection, Codex home, registration, account and mode."
  const { connection, profile, registration, account, mode } = binding
  if (typeof connection !== "string" || !connection.trim()) return "Name the connection."
  if (typeof profile !== "string" || !isAbsolute(profile)) return "Give the Codex home as an absolute path."
  if (typeof registration !== "string" || !NAME.test(registration)) return "Give the exact registration name."
  if (typeof account !== "string" || !ACCOUNT.test(account)) return "Give the expected account ID as acct_…."
  if (!MODES.has(mode)) return "Give the expected mode as live or sandbox."
}

export function checkRegistration(registrations, name) {
  if (!isObject(registrations) || !Object.hasOwn(registrations, name) || !isObject(registrations[name])) {
    return deny("No such registration in the selected Codex home’s config.toml.", "missing-evidence")
  }
  const entry = registrations[name]
  if (entry.enabled !== undefined && entry.enabled !== true) return deny("The Codex home registration is disabled or invalid.", "missing-evidence")
  if (entry.command !== undefined || !ENDPOINTS.has(entry.url)) return deny("The Codex home registration does not point to Stripe's hosted MCP server.", "mismatch")
  if (["http_headers", "env_http_headers", "http_headers_helper", "http_headers_helper_env_vars"].some(key => Object.hasOwn(entry, key))) {
    return deny("The Codex home registration configures extra headers, which can select another account.", "ambiguous")
  }
  if (entry.bearer_token_env_var !== undefined) {
    if (typeof entry.bearer_token_env_var !== "string" || !entry.bearer_token_env_var.trim()) return deny("The Codex home registration's bearer token setting is invalid.", "missing-evidence")
    return deny("Sign-in is unverified. Agent keys are unsupported: the account info read does not prove live or sandbox mode.", "missing-evidence")
  }
  return deny("Sign-in is unverified. OAuth identity verification is unsupported: no identity-only account and mode read has been confirmed through the Everyplace gateway.", "missing-evidence")
}

function readConfig(profile) {
  try {
    const text = readFileSync(join(profile, "config.toml"), "utf8").replace(/^\uFEFF/, "")
    return parseToml(text, { integersAsBigInt: "asNeeded" })
  } catch {
    return null
  }
}

function readRegistration({ profile, registration }, configs) {
  if (!configs.has(profile)) configs.set(profile, readConfig(profile))
  const config = configs.get(profile)
  if (!config) return deny("Couldn't read or parse config.toml in the selected Codex home.", "missing-evidence")
  return checkRegistration(config.mcp_servers, registration)
}

/**
 * Checks the selected registration without exporting the listing or opening a Stripe session.
 * `configs` holds the Codex configs one check has already read, by home.
 */
export function verifyIdentity(binding, configs = new Map()) {
  const badBinding = checkBinding(binding)
  if (badBinding) return deny(badBinding, "missing-evidence")
  return { ...readRegistration(binding, configs), connection: binding.connection, permissions: PERMISSIONS }
}

/** Two connections can’t share one Codex home registration. */
export function verifyConnections(list) {
  if (!Array.isArray(list) || !list.length) return [deny("Give one binding per connection.", "missing-evidence")]
  const seen = new Map()
  for (const binding of list) {
    for (const key of [`connection ${binding?.connection}`, `registration ${binding?.profile}#${binding?.registration}`]) seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  const configs = new Map()
  return list.map((binding) => {
    const { connection, profile, registration } = binding ?? {}
    if (seen.get(`connection ${connection}`) > 1) return { ...deny("Two entries name this connection.", "ambiguous"), connection, permissions: PERMISSIONS }
    if (seen.get(`registration ${profile}#${registration}`) > 1) return { ...deny("Another connection uses the same Codex home registration.", "ambiguous"), connection, permissions: PERMISSIONS }
    return verifyIdentity(binding, configs)
  })
}

export function stripeAccess(args, { log }) {
  if (args.length !== 1 || !args[0]) throw new Error("Usage: everyplace stripe-access <bindings.json>")
  let results
  try {
    results = verifyConnections(JSON.parse(readFileSync(args[0], "utf8")))
  } catch (error) {
    results = [deny(error instanceof SyntaxError ? "The bindings file is not JSON." : "The bindings file could not be read.", "missing-evidence")]
  }
  log(JSON.stringify(results, null, 2))
  return 1
}
