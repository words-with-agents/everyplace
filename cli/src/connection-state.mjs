// One classifier for what a connection still needs on this computer, used by the gateway's search and fault
// text and by `connections check`. Command text comes from fixed templates and a key matching SERVER, so saved
// names and URLs never reach it, and a key never starts with "-", so it cannot be read as a flag.

import { containsSecret } from "./redaction.mjs"

export const KEY = /^[a-z0-9_][a-z0-9_-]*$/
// Wider than the keys `add` makes, so a name registered by hand can still be signed in, granted and revoked.
export const SERVER = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/
// The status the Codex session gives a connection that did not report within its wait. Codex never sends it.
export const UNANSWERED = "unanswered"

const DESCRIPTIONS = {
  registration: "Saved connection. Not registered on this computer.",
  "sign-in": "Saved connection. Not signed in on this computer.",
  grant: "Saved connection. Not granted to this gateway.",
  connection: "Saved connection. Cannot connect on this computer.",
}

const COMMANDS = {
  registration: key => `everyplace connections add ${key}`,
  "sign-in": key => `everyplace connections login ${key}`,
  grant: key => `everyplace connections grant ${key} --reads`,
  connection: () => "everyplace connections check",
}

/** Why a live server from Codex's status list serves no tools, from Codex's own fields, or undefined when it does. */
export function liveFault(server) {
  if (!server || server.runtimeStatus === "disabled") return "disabled"
  if (server.authStatus === "notLoggedIn" || server.runtimeStatus === "authenticationRequired") return "sign-in"
  if (server.runtimeStatus === "loading") return "loading"
  if (server.runtimeStatus === "starting") return "starting"
  if (server.runtimeStatus === UNANSWERED) return "slow"
  if (server.runtimeStatus !== "connected") return "failed"
  // Codex also fills toolsError when startup fails, so this only means a tools error once connected.
  if (server.toolsError) return "tools"
}

/**
 * The step a connection still needs: `registration`, `sign-in`, `grant` or `connection`, or undefined.
 * - `key`: its registered name, undefined when it is not registered.
 * - `live`: its row in Codex's status list, when known. Otherwise `authStatus` from `codex mcp list` decides sign-in.
 * - `granted`: whether a gateway may use it. Undefined skips the grant step.
 * A server the owner disabled, or one still starting or slow to answer, needs no command from here.
 */
export function missingStep({ key, live, authStatus, enabled = true, granted }) {
  if (key === undefined) return "registration"
  const fault = live && liveFault(live)
  if (!enabled || fault === "disabled") return
  if (live ? fault === "sign-in" : authStatus === "notLoggedIn") return "sign-in"
  if (granted === false) return "grant"
  if (fault && fault !== "starting" && fault !== "slow" && fault !== "loading") return "connection"
}

/** Whether a saved name is plain enough to print. */
export const isShown = name => typeof name === "string" && /^[\p{L}\p{N} ._-]{1,64}$/u.test(name) && !containsSecret(name)

/** The key `add` gives a saved connection: "Google Calendar" is `google_calendar`. Not a KEY when the name gives none. */
export function keyFor(name) {
  if (!isShown(name)) return ""
  return KEY.test(name) ? name : name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")
}

/** Resolve unambiguous `connections add` keys. Only count names if a registration is missing. */
export function registrationKeys(names, taken) {
  let counts
  return name => {
    const key = keyFor(name)
    if (!key || taken.has(key)) return ""
    if (!counts) {
      counts = new Map()
      for (const other of names) {
        const normalized = keyFor(other)
        counts.set(normalized, (counts.get(normalized) ?? 0) + 1)
      }
    }
    return counts.get(key) > 1 ? "" : key
  }
}

/** The command that does `missing` for `key`, or undefined when the key cannot be named safely. */
export const setupCommand = (missing, key) => SERVER.test(key ?? "") && !containsSecret(key) ? COMMANDS[missing](key) : undefined

/**
 * The missing step for one saved connection `{ name, url }`, as `{ path, description, setup: { missing, command } }`,
 * or undefined when it works or its key cannot be named safely.
 * An address registered twice needs nothing once one of its keys works.
 * - `servers`: `mcp_servers` from the Codex home's config.toml.
 * - `listed`: rows of `codex mcp list --json`, for sign-in state without starting servers.
 * - `live`: app-server status rows, known for granted keys.
 * - `granted`: every granted `server.tool` path.
 */
export function setupStep({ name, url }, { servers = {}, listed = [], live = [], granted = [] }) {
  const address = URL.parse(url)?.href
  const keys = Object.keys(servers).filter(key => address !== undefined && URL.parse(servers[key]?.url)?.href === address)
  const enabled = keys.filter(key => servers[key].enabled !== false)
  if (keys.length && !enabled.length) return
  const steps = enabled.map(key => missingStep({
    key, live: live.find(entry => entry.name === key),
    authStatus: listed.find(entry => entry.name === key)?.auth_status === "not_logged_in" ? "notLoggedIn" : undefined,
    granted: [...granted].some(path => path.startsWith(key + ".")),
  }))
  const missing = keys.length ? steps.every(Boolean) && steps[0] : "registration"
  const path = enabled[0] ?? name
  const command = missing && setupCommand(missing, path)
  if (command) return { path, description: DESCRIPTIONS[missing], setup: { missing, command } }
}
