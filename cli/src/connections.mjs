import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { containsSecret } from "./redaction.mjs"

// An ephemeral thread starts Codex's configured MCP clients. Never start a turn or answer approvals.
export async function withCodexMcp(env, cwd, use, { overrides = [], waitFor, deferClose } = {}) {
  const timeout = 45_000
  const deadline = performance.now() + timeout
  const child = spawn("codex", [...overrides, "app-server", "--stdio"], {
    env, cwd, stdio: ["pipe", "pipe", "ignore"], timeout, killSignal: "SIGKILL",
  })
  await once(child, "spawn")
  const exited = once(child, "exit")
  child.stdin.on("error", () => child.kill())
  const reader = createInterface({ input: child.stdout })
  const lines = reader[Symbol.asyncIterator]()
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
    await request("initialize", { clientInfo: { name: "everyplace", version: "1.0" }, capabilities: { experimentalApi: true } })
    send({ method: "initialized", params: {} })
    const { thread } = await request("thread/start", {
      ephemeral: true, cwd, approvalPolicy: "never", sandbox: "read-only",
    })
    async function snapshot() {
      const servers = []
      let cursor
      do {
        const page = await request("mcpServerStatus/list", { threadId: thread.id, serverName: waitFor, detail: "toolsAndAuthOnly", cursor })
        servers.push(...page.data)
        cursor = page.nextCursor
      } while (cursor)
      return servers
    }
    const run = servers => use(servers, (server, tool, args) => request("mcpServer/tool/call", {
      threadId: thread.id, server: server.name, environmentId: server.environmentId, tool, arguments: args,
    }))
    let servers = await snapshot()
    const pending = () => servers.some(server => server.runtimeStatus === "starting" &&
      (waitFor === undefined || server.name === waitFor))
    if (!pending()) return await run(servers)
    const startupDeadline = Math.min(deadline, performance.now() + 5_000)
    let expired = false
    const startupTimer = setTimeout(() => {
      expired = true
      reader.close()
    }, startupDeadline - performance.now())
    try {
      while (pending()) {
        await delay(200)
        if (expired || performance.now() >= startupDeadline) break
        servers = await snapshot()
      }
    } catch (error) {
      if (!expired && performance.now() < deadline) throw error
    } finally {
      clearTimeout(startupTimer)
    }
    return await run(servers)
  } finally {
    reader.close()
    child.stdin.end()
    const timeout = setTimeout(() => child.kill("SIGKILL"), 1500)
    const closed = exited.then(() => clearTimeout(timeout))
    if (deferClose) deferClose(closed)
    else await closed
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

export function isExecutorUrl(url) {
  return url.hostname === "mcp.executor.sh" || url.hostname.startsWith("executor.") ||
    (url.pathname === "/mcp" && url.searchParams.has("connection"))
}

export async function configuredMcpServers(env, cwd) {
  const { stdout } = await promisify(execFile)("codex", ["mcp", "list", "--json"], { env, cwd, timeout: 15_000 })
  return JSON.parse(stdout)
}

function describe(name, server, live, url) {
  const auth = live ? live.authStatus : configuredAuth.get(server?.auth_status)
  const tools = Object.keys(live?.tools ?? {}).length
  const executor = url
    ? isExecutorUrl(url)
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
    const url = live.httpUrl ? new URL(live.httpUrl) : null
    const hint = live.httpUrl === undefined && server?.transport.url ? new URL(server.transport.url) : null
    return {
      server: server ?? live, live,
      url: live.httpOrigin && url?.origin !== live.httpOrigin ? null : url,
      hint: live.httpOrigin && hint?.origin !== live.httpOrigin ? null : hint,
    }
  })
  for (const server of configured) {
    if (!seen.has(server)) servers.push({ server, url: server.transport.url ? new URL(server.transport.url) : null })
  }
  const matches = new Set()
  const connections = []
  for (const { name, url } of workspace) {
    const target = new URL(url)
    const registrations = servers.filter(entry => entry.url?.href === target.href)
    if (!registrations.length) {
      const hinted = servers.find(entry => entry.hint?.href === target.href)
      connections.push(describe(name, hinted?.server, null, target))
    }
    for (const entry of registrations) {
      matches.add(entry)
      connections.push(describe(name, entry.server, entry.live, target))
    }
  }
  for (const entry of servers) {
    if (!matches.has(entry)) connections.push(describe(null, entry.server, entry.live, entry.url ?? entry.hint))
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
    const cwd = process.cwd()
    report = compare(workspace, await configuredMcpServers(env, cwd), await withCodexMcp(env, cwd, servers => servers))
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
