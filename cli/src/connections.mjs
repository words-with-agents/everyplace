import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { containsSecret } from "./redaction.mjs"

// An ephemeral thread starts Codex's configured MCP clients. Never start a turn or answer approvals.
async function inventory(env) {
  const child = spawn("codex", ["app-server", "--stdio"], {
    env, stdio: ["pipe", "pipe", "ignore"], timeout: 45_000, killSignal: "SIGKILL",
  })
  await once(child, "spawn")
  const exited = once(child, "exit")
  child.stdin.on("error", () => child.kill())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const send = message => child.stdin.write(JSON.stringify(message) + "\n")
  async function request(method, params) {
    send({ id: ++id, method, params })
    while (true) {
      const line = await lines.next()
      if (line.done) throw new Error("Missing Codex response")
      const message = JSON.parse(line.value)
      if (message.id !== id || message.method) continue
      if (message.error) throw new Error("Codex request failed")
      return message.result
    }
  }

  try {
    await request("initialize", { clientInfo: { name: "loadout", version: "1.0" }, capabilities: { experimentalApi: true } })
    send({ method: "initialized", params: {} })
    const { thread } = await request("thread/start", {
      ephemeral: true, cwd: process.cwd(), approvalPolicy: "never", sandbox: "read-only",
    })
    const servers = []
    let cursor
    do {
      const page = await request("mcpServerStatus/list", { threadId: thread.id, detail: "toolsAndAuthOnly", cursor })
      servers.push(...page.data)
      cursor = page.nextCursor
    } while (cursor)
    return servers
  } finally {
    child.stdin.end()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 1500)
    await exited
    clearTimeout(timeout)
  }
}

function status(server, live, tools, auth) {
  if (!server) return "missing"
  if (server.enabled === false || live?.runtimeStatus === "disabled") return "disabled"
  if (live?.runtimeStatus === "authenticationRequired" || auth === "notLoggedIn") return "login-required"
  if (live?.toolsError || ["failed", "cancelled"].includes(live?.runtimeStatus)) return "failed"
  if (live?.runtimeStatus !== "connected") return "unavailable"
  return tools ? "discovered" : "no-tools"
}

function label(name) {
  return typeof name === "string" && /^[\p{L}\p{N} ._-]{1,64}$/u.test(name) && !containsSecret(name) ? name : "[hidden]"
}

const configuredAuth = new Map([
  ["unsupported", "unsupported"], ["not_logged_in", "notLoggedIn"], ["bearer_token", "bearerToken"], ["o_auth", "oAuth"],
])
const authStates = new Set(configuredAuth.values())

function describe(name, server, live, url) {
  const auth = live ? live.authStatus : configuredAuth.get(server?.auth_status)
  const tools = Object.keys(live?.tools ?? {}).length
  const executor = url
    ? url.hostname === "mcp.executor.sh" || (url.pathname === "/mcp" && url.searchParams.has("connection"))
    : basename(server.transport?.command ?? "") === "executor"
  return {
    origin: name ? "workspace" : "local",
    name: label(name ?? server.name),
    server: server ? label(server.name) : null,
    status: status(server, live, tools, auth),
    auth: authStates.has(auth) ? auth : "unknown",
    tools, executor,
  }
}

function compare(workspace, configured, runtime) {
  const seen = new Set()
  const servers = runtime.map(live => {
    const server = configured.find(entry => entry.name === live.name)
    if (server) seen.add(server)
    const endpoint = live.httpUrl === undefined ? server?.transport.url : live.httpUrl
    const url = endpoint ? new URL(endpoint) : null
    return { server: server ?? live, live, url: live.httpOrigin && url?.origin !== live.httpOrigin ? null : url }
  })
  for (const server of configured) {
    if (!seen.has(server)) servers.push({ server, url: server.transport.url ? new URL(server.transport.url) : null })
  }
  const matches = new Set()
  const connections = []
  for (const { name, url } of workspace) {
    const target = new URL(url)
    const registrations = servers.filter(entry => entry.url?.href === target.href)
    if (!registrations.length) connections.push(describe(name, null, null, target))
    for (const entry of registrations) {
      matches.add(entry)
      connections.push(describe(name, entry.server, entry.live, target))
    }
  }
  for (const entry of servers) {
    if (!matches.has(entry)) connections.push(describe(null, entry.server, entry.live, entry.url))
  }
  return { toolsCalled: false, executor: connections.some(row => row.executor), connections }
}

export async function checkConnections(store, env, log, json) {
  let workspace
  try {
    workspace = JSON.parse(readFileSync(join(store, "connections.json"), "utf8"))
    if (!Array.isArray(workspace) || workspace.some(row => typeof row.name !== "string" || !row.name || !URL.canParse(row.url))) throw new Error()
  } catch {
    throw new Error("Cannot read connections.json. Sync this workspace first.")
  }
  let report
  try {
    const { stdout } = await promisify(execFile)("codex", ["mcp", "list", "--json"], { env, timeout: 15_000 })
    report = compare(workspace, JSON.parse(stdout), await inventory(env))
  } catch {
    throw new Error("Cannot check MCP servers. Check Codex and the selected CODEX_HOME.")
  }
  if (json) log(JSON.stringify(report, null, 2))
  else {
    for (const row of report.connections) {
      const alias = row.server && row.server !== row.name ? ` (${row.server})` : ""
      log(`${row.origin} · ${row.name}${alias} · ${row.status} · auth ${row.auth} · ${row.tools} tools${row.executor ? " · Executor" : ""}`)
    }
    log("No tools were called. Verify access with a read in Codex.")
  }
  return report.executor || report.connections.some(row => row.status !== "discovered") ? 2 : 0
}
