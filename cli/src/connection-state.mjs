// Which setup step a saved connection still needs on this computer, and the command that does it.
// Command text comes from fixed templates and a key matching KEY, so saved names and URLs never reach it.

export const KEY = /^[a-z0-9_-]+$/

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
  connection: key => `everyplace connections login ${key}`,
}

/**
 * The missing step for one saved connection `{ name, url }`, as `{ path, description, setup: { missing, command } }`,
 * or undefined when it works or its key cannot be named safely.
 * - `servers`: `mcp_servers` from the Codex home's config.toml.
 * - `listed`: rows of `codex mcp list --json`, for sign-in state without starting servers.
 * - `live`: app-server status rows, known for granted keys.
 * - `granted`: every granted `server.tool` path.
 */
export function setupStep({ name, url }, { servers = {}, listed = [], live = [], granted = [] }) {
  const key = Object.keys(servers).find(entry => servers[entry]?.url === url)
  const step = (missing, path) => KEY.test(path)
    ? { path, description: DESCRIPTIONS[missing], setup: { missing, command: COMMANDS[missing](path) } }
    : undefined
  if (key === undefined) return step("registration", name)
  const status = live.find(entry => entry.name === key)
  const signedOut = status ? status.authStatus === "notLoggedIn" : listed.find(entry => entry.name === key)?.auth_status === "not_logged_in"
  if (signedOut) return step("sign-in", key)
  if (![...granted].some(path => path.startsWith(key + "."))) return step("grant", key)
  if (status && (status.runtimeStatus !== "connected" || status.toolsError)) return step("connection", key)
}
