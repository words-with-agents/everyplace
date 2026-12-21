import { homedir } from "node:os"
import { basename, join, relative } from "node:path"
import { canProbe, configuredMcpServers, connectionStatus, withCodexMcp } from "./connections.mjs"
import { writeFile } from "./files.mjs"
import { verificationServers } from "./gateway-data.mjs"

const nonempty = value => typeof value === "string" && value.trim().length > 0
const reads = {
  gmail: {
    tool: "list_labels",
    valid: data => Array.isArray(data?.labels) && data.labels.some(label => label?.labelId === "INBOX"),
  },
  notion: {
    tool: "notion-get-self",
    valid: data => nonempty(data?.user?.id) && nonempty(data?.workspace?.id),
  },
  github: {
    tool: "get_me",
    valid: data => nonempty(data?.login) && (nonempty(data.id) || Number.isSafeInteger(data.id)),
  },
  linear: {
    tool: "get_user", args: { query: "me" },
    valid: data => nonempty(data?.id) && nonempty(data.name),
  },
  slack: {
    tool: "slack_search_users", args: { query: "everyplace-check@example.invalid" },
    valid: data => Array.isArray(data?.users) && data.users.length === 0,
  },
}

// The bundled gh bridge verifies its pinned account. It cannot certify GitHub's hosted MCP server.
function githubBridge({ transport }, releases) {
  const { type, command, args } = transport
  return type === "stdio" && basename(command) === "node" && args?.[1] === "github"
    && /^[a-z0-9_-]+\/package\/bin\/everyplace\.mjs$/i.test(relative(releases, args[0]))
    && args.includes("--login") && args.includes("--repo")
}

async function check(server, live, read, call) {
  const state = connectionStatus(server, live, Object.keys(live?.tools ?? {}).length, live?.authStatus)
  if (state !== "discovered") return state
  if (!canProbe(live, read.tool)) return "unsupported"
  try {
    const result = await call(live, read.tool, read.args ?? {})
    if (result?.isError) return "read-failed"
    const data = result?.structuredContent ?? JSON.parse(result?.content?.[0]?.text)
    if (data?.error || data?.ok === false) return "read-failed"
    return read.valid(data) ? "verified" : "unexpected-response"
  } catch (error) {
    if (error.code === "CODEX_SCOPE") return "insufficient-scope"
    return error instanceof SyntaxError ? "unexpected-response" : "unavailable"
  }
}

function sameEndpoint(live, url) {
  if (url) return live.httpUrl === url && (!live.httpOrigin || live.httpOrigin === new URL(url).origin)
  return !live.httpUrl && !live.httpOrigin && !live.pluginId && (!live.environmentId || live.environmentId === "local")
}

async function inspect(env) {
  const cwd = process.cwd()
  const configured = await configuredMcpServers(env, cwd)
  const targets = Object.entries(reads).map(([id, read]) => {
    const url = verificationServers.get(id)
    const servers = configured.filter(server => url && server.transport.url === url)
    return { id, read, url, servers }
  })
  const releases = join(env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share"), "everyplace", "releases")
  const bridges = configured.filter(server => githubBridge(server, releases))
  if (bridges.length) {
    const read = { tool: "github_identity", valid: data => data?.matches === true }
    targets.push({ id: "github-local", read, servers: bridges })
  }
  const waitForSet = new Set(targets.flatMap(target => target.servers.map(server => server.name)))
  const run = async (runtime, call) => Promise.all(targets.map(async ({ id, read, url, servers }) => {
    if (servers.length > 1) return { id, status: "ambiguous" }
    const [server] = servers
    if (!server) return { id, status: "missing" }
    const matches = runtime.filter(live => live.name === server.name)
    if (matches.length > 1) return { id, status: "ambiguous" }
    const [live] = matches
    if (live && !sameEndpoint(live, url)) return { id, status: "unavailable" }
    return { id, status: await check(server, live, read, call) }
  }))
  if (!waitForSet.size) return run([])
  try {
    return await withCodexMcp(env, cwd, run, { waitForSet })
  } catch {
    // Keep configured bridges and distinguish missing or disabled servers from unreachable ones.
    return run([])
  }
}

export async function checkCatalog(data, env, log, json) {
  let results
  try {
    results = await inspect(env)
  } catch {
    // The failed process may have printed credentials. Keep only the failure category.
    results = Object.keys(reads).map(id => ({ id, status: "unavailable" }))
  }
  const report = { checkedAt: new Date().toISOString(), results }
  // Local only. Replace the last check, keeping one outcome per provider and no response bodies.
  writeFile(join(data, "catalog-check.json"), JSON.stringify(report) + "\n")
  if (json) log(JSON.stringify(report))
  else for (const result of results) log(`${result.id} · ${result.status}`)
  if (results.some(result => !["verified", "missing", "disabled"].includes(result.status))) return 1
  return results.every(result => result.status === "verified") ? 0 : 2
}
