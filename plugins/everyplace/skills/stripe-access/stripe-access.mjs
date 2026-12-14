#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs"
import { isAbsolute } from "node:path"

// Stripe's hosted MCP server. Its docs register it both with and without the trailing slash.
const ENDPOINTS = new Set(["https://mcp.stripe.com", "https://mcp.stripe.com/"])
// Shapes from Stripe's own agent skills (stripe/ai, stripe-bfcm-dashboard/references/queries.md):
// an OAuth session lists accounts with their mode; a key session reports one account with no mode.
export const IDENTITY_TOOL = { oauth: "list_available_accounts_or_orgs", key: "get_stripe_account_info" }
const MODES = new Set(["live", "sandbox"])
const ACCOUNT = /^acct_[A-Za-z0-9]{1,64}$/
const NAME = /^[A-Za-z0-9_-]{1,64}$/
const PERMISSIONS = "unverified: neither tool reports the grant, and the tools a session lists cannot show what the credential may do"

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

/** Reads one `codex mcp list --json` entry. Never reads the credential, only how it is supplied. */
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

function toolResult(result) {
  if (!isObject(result)) return null
  if (result.isError) return { error: true }
  if (isObject(result.structuredContent)) return result.structuredContent
  const blocks = Array.isArray(result.content) ? result.content : []
  if (blocks.length !== 1 || blocks[0]?.type !== "text" || typeof blocks[0].text !== "string") return null
  try {
    const value = JSON.parse(blocks[0].text)
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

function checkAccounts(value, { account, mode }) {
  if (!Array.isArray(value.accounts) || !value.accounts.length) return deny("The session listed no accounts.", "missing-evidence")
  if (value.accounts.length !== 1) return deny(`The session reaches ${value.accounts.length} accounts or organizations, not one.`, "ambiguous")
  const [entry] = value.accounts
  if (typeof entry?.stripe_context !== "string" || typeof entry.livemode !== "boolean") return deny("The listed account has no ID or mode.", "missing-evidence")
  if (!entry.stripe_context.startsWith("acct_")) return deny("The session is bound to an organization, not one account.", "ambiguous")
  if (entry.stripe_context !== account) return deny("The session is bound to another account.", "mismatch")
  if (entry.livemode !== (mode === "live")) return deny(`The session is bound to ${entry.livemode ? "live" : "sandbox"} mode.`, "mismatch")
  return { ok: true }
}

function checkKeyAccount(value, { account }) {
  if (typeof value.account_id !== "string") return deny("The session reported no account ID.", "missing-evidence")
  if (value.account_id !== account) return deny("The key belongs to another account.", "mismatch")
  // The account matches, but Stripe reports no mode for a key session and the key itself must stay unread.
  return deny("get_stripe_account_info reports no mode, so a key session cannot prove live or sandbox.", "missing-evidence")
}

/**
 * Checks one connection's identity: the selected profile's registration and the account and mode its session reports.
 * Grants nothing and never upgrades permissions, which stay unverified.
 */
export function verifyIdentity(evidence) {
  const binding = evidence?.binding
  const badBinding = checkBinding(binding)
  if (badBinding) return deny(badBinding, "missing-evidence")
  const result = (() => {
    if (evidence.profile !== binding.profile) return deny("The evidence comes from another profile.", "mismatch")
    const registration = checkRegistration(evidence.registrations, binding.registration)
    if (!registration.ok) return registration
    const path = `${binding.registration}.${IDENTITY_TOOL[registration.auth]}`
    if (evidence.identity?.path !== path) return deny(`Call ${path} through the gateway for this registration.`, "missing-evidence")
    const value = toolResult(evidence.identity.result)
    if (!value) return deny("The identity read returned nothing recognizable.", "missing-evidence")
    if (value.error) return deny("The identity read failed. Check the sign-in.", "login")
    return registration.auth === "oauth" ? checkAccounts(value, binding) : checkKeyAccount(value, binding)
  })()
  const { connection, account, mode } = binding
  return result.ok ? { ok: true, connection, account, mode, permissions: PERMISSIONS } : { ...result, connection, permissions: PERMISSIONS }
}

/** Checks each connection on its own evidence. Two connections can't share one profile registration. */
export function verifyConnections(list) {
  if (!Array.isArray(list) || !list.length) return [deny("Give one evidence entry per connection.", "missing-evidence")]
  const seen = new Map()
  for (const entry of list) {
    const binding = entry?.binding
    for (const key of [`connection ${binding?.connection}`, `registration ${binding?.profile}#${binding?.registration}`]) seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return list.map((evidence) => {
    const { connection, profile, registration } = evidence?.binding ?? {}
    if (seen.get(`connection ${connection}`) > 1) return { ...deny("Two entries name this connection.", "ambiguous"), connection, permissions: PERMISSIONS }
    if (seen.get(`registration ${profile}#${registration}`) > 1) return { ...deny("Another connection uses the same profile registration.", "ambiguous"), connection, permissions: PERMISSIONS }
    return verifyIdentity(evidence)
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
    console.error("Usage: node stripe-access.mjs <evidence.json>")
    process.exit(2)
  }
  let results
  try {
    results = verifyConnections(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    results = [deny("The evidence file is not JSON.", "missing-evidence")]
  }
  console.log(JSON.stringify(results, null, 2))
  process.exitCode = results.every(result => result.ok) ? 0 : 1
}
