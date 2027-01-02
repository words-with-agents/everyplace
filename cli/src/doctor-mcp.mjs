import { readFileSync } from "node:fs"
import { basename } from "node:path"
import { parse as parseToml } from "smol-toml"
import { locations } from "./agent-files.mjs"

const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD|AUTH/i
const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)
const withoutBom = text => (text.startsWith("\uFEFF") ? text.slice(1) : text)

function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return undefined
    throw error
  }
}

function readJsonObject(file) {
  const text = readText(file)
  if (text === undefined) return {}
  try {
    const root = JSON.parse(withoutBom(text))
    if (!isRecord(root)) return { error: "not an object" }
    return { root }
  } catch {
    return { error: "invalid json" }
  }
}

export function isExecutorUrl(url) {
  return url.hostname === "mcp.executor.sh" || url.hostname.startsWith("executor.") ||
    (url.pathname === "/mcp" && url.searchParams.has("connection"))
}

/** What a server needs to sign in, by kind and variable name. Never a value, a path or a full URL. */
function describeServer(agent, scope, name, server, checkPortable) {
  const auth = []
  const reference = (value) => /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(String(value))?.[1]
  const out = { agent, scope, name, transport: server.command !== undefined ? "stdio" : server.type ?? "http", auth }
  if (server.url !== undefined) {
    try {
      const url = new URL(server.url)
      out.host = url.host
      if (url.search) auth.push("URL query")
      if (isExecutorUrl(url)) out.executor = true
    } catch {
      out.host = null
    }
  }
  if (typeof server.command === "string" && basename(server.command) === "executor") out.executor = true
  if (out.executor) auth.push("Executor connection")
  for (const [key, value] of Object.entries(server.headers ?? {}))
    auth.push(reference(value) ? `header ${key} from ${reference(value)}` : `literal header ${key}`)
  for (const [key, value] of Object.entries(server.env ?? {}))
    if (reference(value)) auth.push(`env ${key} from ${reference(value)}`)
    else if (SECRET_NAME.test(key)) auth.push(`literal env ${key}`)
  if (server.headersHelper !== undefined) auth.push("header helper")
  if (server.oauth !== undefined) auth.push("OAuth client settings")
  if (checkPortable) out.portable = Boolean(checkPortable(name, server))
  return out
}

/** User and per-project servers from the selected Claude configuration. */
export function claudeServers(home, show, problems, env, checkPortable) {
  const file = locations("claude", home, env).mcp.files[0]
  const { root, error } = readJsonObject(file)
  if (error || (root?.mcpServers !== undefined && !isRecord(root.mcpServers))) {
    problems.push(show ? `${show(file)} could not be read` : "Claude MCP configuration could not be read")
  }
  if (!root) return []
  const scopes = [["user", isRecord(root.mcpServers) ? root.mcpServers : undefined]]
  if (show && isRecord(root.projects)) {
    for (const [project, config] of Object.entries(root.projects)) {
      scopes.push([show(project), isRecord(config?.mcpServers) ? config.mcpServers : undefined])
    }
  }
  return scopes.flatMap(([scope, servers]) =>
    Object.entries(servers ?? {}).flatMap(([name, server]) => {
      try {
        if (isRecord(server) && (server.type === undefined || typeof server.type === "string"))
          return [describeServer("claude-code", scope, name, server, checkPortable)]
      } catch {
        // A malformed nested value can fail string conversion.
      }
      problems.push(`${show ? show(file) : "Claude MCP configuration"} has an invalid MCP server`)
      return []
    }),
  )
}

export function antigravityServers(home, show, problems, checkPortable) {
  const file = locations("antigravity", home).mcp.files[0]
  const { root, error } = readJsonObject(file)
  if (error || (root?.mcpServers !== undefined && !isRecord(root.mcpServers))) problems.push(`${show(file)} could not be read`)
  if (!isRecord(root?.mcpServers)) return []
  return Object.entries(root.mcpServers).flatMap(([name, server]) => {
    if (!isRecord(server)) {
      problems.push(`${show(file)} has an invalid MCP server`)
      return []
    }
    const { serverUrl, disabled, ...entry } = server
    if (serverUrl !== undefined) entry.url = serverUrl
    const report = describeServer("antigravity", "user", name, entry, checkPortable)
    if (disabled) report.disabled = true
    return [report]
  })
}

/** Servers from Codex's config.toml, turned into the definition shape skillrc reads. */
export function codexServers(file, problems, checkPortable) {
  try {
    const text = readText(file)
    if (text === undefined) return []
    const { mcp_servers: servers } = parseToml(withoutBom(text), { integersAsBigInt: "asNeeded" })
    if (servers === undefined) return []
    if (!isRecord(servers) || servers instanceof Date) throw new Error("Expected an MCP servers table")
    return Object.entries(servers).map(([name, table]) => {
      if (!isRecord(table) || table instanceof Date) throw new Error("Expected an MCP server table")
      if (table.command !== undefined) return describeServer("codex", "user", name, { command: table.command, args: table.args, env: table.env, cwd: table.cwd }, checkPortable)
      const headers = { ...table.http_headers }
      for (const [key, variable] of Object.entries(table.env_http_headers ?? {})) headers[key] = `\${${variable}}`
      if (table.bearer_token_env_var) headers.Authorization = `Bearer \${${table.bearer_token_env_var}}`
      return describeServer("codex", "user", name, { type: "http", url: table.url, headers, headersHelper: table.http_headers_helper }, checkPortable)
    })
  } catch {
    problems.push("Codex config.toml could not be read")
    return []
  }
}

/** Count user registrations only. Never start a server or send its name, URL or credentials. */
export function doctorMcp(home, env = {}) {
  function count(read) {
    const problems = []
    try {
      const servers = read(problems)
      if (problems.length) return null
      return { configured: servers.length, executor: servers.filter(server => server.executor).length }
    } catch {
      return null
    }
  }
  return {
    claude: count(problems => claudeServers(home, null, problems, env)),
    codex: count(problems => codexServers(locations("codex", home, env).mcp.files[0], problems)),
    antigravity: count(problems => antigravityServers(home, String, problems)),
  }
}
