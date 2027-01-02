// Harness for test/connection-setup.test.ts: temporary homes, a fake `codex`, a fake authorization server
// and runners for the CLI and the gateway. Outside the *.test.* glob on purpose.
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, relative } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { parse as parseToml } from "smol-toml"

const here = dirname(fileURLToPath(import.meta.url))
export const cliEntry = join(here, "..", "cli", "bin", "everyplace.mjs")
export const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
export const GMAIL_URL = "https://gmailmcp.googleapis.com/mcp/v1"
export const CLIENT_ID = "1234-fixture.apps.googleusercontent.com"
export const CLIENT_SECRET = "GOCSPX-fixture-" + "s3cr3t".repeat(4)

const read = (name, description) => ({
  name, description,
  inputSchema: { type: "object", properties: { calendarId: { type: "string" }, query: { type: "string" } } },
  annotations: { readOnlyHint: true, destructiveHint: false },
})
const CALENDAR_READS = ["list_events", "get_event", "list_calendars", "get_calendar", "query_free_busy", "list_colors", "get_settings", "list_acl"]
export const CALENDAR_TOOLS = Object.fromEntries([
  ...CALENDAR_READS.map(name => [name, read(name, `Calendar ${name.replaceAll("_", " ")}`)]),
  ["create_event", {
    name: "create_event", description: "Create a calendar event",
    inputSchema: { type: "object", properties: { calendarId: { type: "string" }, summary: { type: "string" } }, required: ["calendarId"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
  }],
  ["delete_event", {
    name: "delete_event", description: "Delete a calendar event",
    inputSchema: { type: "object", properties: { calendarId: { type: "string" }, eventId: { type: "string" } } },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }],
])
export const CALENDAR_READ_PATHS = CALENDAR_READS.map(name => `google_calendar.${name}`)
const GMAIL_TOOLS = { search_threads: read("search_threads", "Search mail threads"), get_thread: read("get_thread", "Read a mail thread") }
const toolsFor = url => {
  const host = URL.parse(url)?.hostname ?? ""
  if (host === "calendarmcp.googleapis.com") return CALENDAR_TOOLS
  if (host === "gmailmcp.googleapis.com") return GMAIL_TOOLS
  if (host.includes("linear")) return { list_issues: read("list_issues", "List issues") }
  return { search: read("search", "Search pages") }
}

export const sha256 = data => createHash("sha256").update(data).digest("hex")
const jsonLines = file => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []

/** Every regular file under `dir` as path → { sha, mode }, to prove a tree unchanged byte for byte. */
export function snapshot(dir) {
  const out = {}
  const walk = folder => {
    if (!existsSync(folder)) return
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) out[relative(dir, path)] = { sha: sha256(readFileSync(path)), mode: statSync(path).mode & 0o777 }
      else if (entry.isSymbolicLink()) out[relative(dir, path)] = { link: true }
    }
  }
  walk(dir)
  return out
}

/** Paths of files under `dirs` whose bytes contain `needle`. */
export function filesContaining(dirs, needle) {
  const found = []
  for (const dir of dirs) {
    for (const rel of Object.keys(snapshot(dir))) {
      const path = join(dir, rel)
      if (!lstatSync(path).isFile()) continue
      if (readFileSync(path).includes(needle)) found.push(path)
    }
  }
  return found
}

export const mode = path => statSync(path).mode & 0o777

export function freePort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, host, () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** A listener that only counts requests, to prove a refused callback reached nothing. */
export async function sentinel(t, host = "127.0.0.1", port = 0) {
  const hits = []
  const server = createServer((req, res) => {
    hits.push(req.url)
    res.end("sentinel")
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, resolve)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { port: server.address().port, hits }
}

/**
 * Fake OAuth authorization server on 127.0.0.1. It issues a refresh token only when the authorization
 * request that produced the code carried access_type=offline. It also answers MCP OAuth discovery, so
 * real Codex can sign in against it.
 */
export async function authServer(t, { register = false, rootOnly = false, onRegister } = {}) {
  const registrations = []
  const authorizations = []
  const tokenRequests = []
  const requests = []
  const codes = new Map()
  let origin
  const metadata = () => ({
    issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
    ...register && { registration_endpoint: origin + "/register" },
  })
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin)
    let body = ""
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, path: url.pathname })
    const send = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers })
      res.end(JSON.stringify(value))
    }
    if (rootOnly && url.pathname === "/.well-known/oauth-protected-resource/mcp") return send(404, {})
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return send(200, { resource: origin + "/mcp", authorization_servers: [origin], bearer_methods_supported: ["header"] })
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server") || url.pathname.startsWith("/.well-known/openid-configuration"))
      return send(200, metadata())
    if (url.pathname === "/mcp")
      return send(401, { error: "unauthorized" }, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` })
    if (req.method === "GET" && (url.pathname === "/authorize" || url.pathname === "/o/oauth2/v2/auth")) {
      const params = Object.fromEntries(url.searchParams)
      authorizations.push(params)
      if (!params.redirect_uri || params.response_type !== "code") return send(400, { error: "invalid_request" })
      const code = "code-" + randomBytes(12).toString("hex")
      codes.set(code, params)
      const target = new URL(params.redirect_uri)
      target.searchParams.set("code", code)
      if (params.state !== undefined) target.searchParams.set("state", params.state)
      res.writeHead(302, { location: target.href })
      return res.end()
    }
    if (register === "refuse" && url.pathname === "/register") return send(400, { error: "invalid_client_metadata" })
    if (register && req.method === "POST" && url.pathname === "/register") {
      registrations.push(JSON.parse(body))
      onRegister?.()
      return send(201, { client_id: "client-" + registrations.length, ...JSON.parse(body) })
    }
    if (req.method === "POST" && url.pathname === "/token") {
      const form = Object.fromEntries(new URLSearchParams(body))
      tokenRequests.push(form)
      if (form.grant_type === "refresh_token") {
        if (!form.refresh_token?.startsWith("rt-")) return send(400, { error: "invalid_grant" })
        return send(200, { access_token: "at-" + randomBytes(8).toString("hex"), token_type: "Bearer", expires_in: 3600 })
      }
      const authorization = codes.get(form.code)
      if (form.grant_type !== "authorization_code" || !authorization) return send(400, { error: "invalid_grant" })
      codes.delete(form.code)
      return send(200, {
        access_token: "at-" + randomBytes(8).toString("hex"), token_type: "Bearer", expires_in: 3600,
        ...authorization.scope !== undefined && { scope: authorization.scope.replaceAll("+", " ") },
        ...authorization.access_type === "offline" && { refresh_token: "rt-" + randomBytes(8).toString("hex") },
      })
    }
    send(404, { error: "not_found" })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise(resolve => {
    server.closeAllConnections()
    server.close(resolve)
  }))
  /** Plays the browser: sends the authorization request here, whatever host it names, and returns where it redirects. */
  const browse = async printed => {
    const url = new URL(printed)
    const response = await fetch(origin + url.pathname + url.search, { redirect: "manual" })
    await response.arrayBuffer()
    return response.headers.get("location")
  }
  const exchange = form => fetch(origin + "/token", { method: "POST", body: new URLSearchParams(form) }).then(response => response.json())
  return { get origin() { return origin }, registrations, authorizations, tokenRequests, requests, browse, exchange }
}

/** Registers a server table as Codex 0.177.4 writes it with `codex mcp add --url --oauth-client-id --oauth-client-secret`. */
export function codexTable(key, url, { clientId = CLIENT_ID, clientSecret = CLIENT_SECRET, oauth = true } = {}) {
  let text = `[mcp_servers.${key}]\nurl = ${JSON.stringify(url)}\n`
  if (oauth) text += `\n[mcp_servers.${key}.oauth]\nclient_id = ${JSON.stringify(clientId)}\nclient_secret = ${JSON.stringify(clientSecret)}\ncallback_url = "http://127.0.0.1/callback"\n`
  return text
}

/** A real `codex` on PATH, resolved without touching the user's Codex home, or undefined. */
export function realCodex(path = process.env.PATH ?? "") {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue
    const file = join(dir, "codex")
    try {
      statSync(file)
      return realpathSync(file)
    } catch {}
  }
}

const tracked = new Set()
function track(t, child) {
  tracked.add(child)
  child.once("exit", () => tracked.delete(child))
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  })
  return child
}

/** Kills every fake codex that logged a pid and is still running. */
function killLogged(log) {
  for (const entry of jsonLines(log)) {
    if (!entry.start) continue
    try {
      process.kill(entry.pid, "SIGKILL")
    } catch {}
  }
}

/** Runs the CLI, or `command` when given, as its own process. Resolves with exit code and both streams. */
export function spawnCli(t, env, args, { cwd, input, command } = {}) {
  const [file, argv] = command ? [command, args] : [process.execPath, [cliEntry, ...args]]
  const child = track(t, spawn(file, argv, { env, cwd, stdio: ["pipe", "pipe", "pipe"] }))
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk })
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk })
  child.stdin.on("error", () => {})
  const exited = new Promise(resolve => child.once("close", code => resolve(code)))
  if (input !== undefined) child.stdin.end(input)
  const handle = {
    child, exited,
    get stdout() { return stdout },
    get stderr() { return stderr },
    get output() { return stdout + stderr },
    write: text => child.stdin.write(text),
    end: () => child.stdin.end(),
    /** Waits until the output matches, failing fast when the process exits first. */
    waitFor(pattern, timeout = 15_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const match = pattern.exec(stdout + stderr)
          if (match) {
            cleanup()
            resolve(match)
          }
        }
        const onExit = code => {
          check()
          cleanup()
          reject(new Error(`CLI exited with ${code} before printing ${pattern}: ${(stdout + stderr).slice(-400)}`))
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error(`Timed out waiting for ${pattern}: ${(stdout + stderr).slice(-400)}`))
        }, timeout)
        const cleanup = () => {
          clearTimeout(timer)
          child.stdout.off("data", check)
          child.stderr.off("data", check)
          child.off("close", onExit)
        }
        child.stdout.on("data", check)
        child.stderr.on("data", check)
        child.once("close", onExit)
        check()
      })
    },
    async result(timeout = 20_000) {
      const timer = setTimeout(() => child.kill("SIGKILL"), timeout)
      const code = await exited
      clearTimeout(timer)
      return { code, stdout, stderr }
    },
  }
  return handle
}

/**
 * One temporary computer: HOME, a Codex home at HOME/.codex (0700), an Everyplace data directory,
 * a bin folder with the fake codex first on PATH, and the logs the fake writes.
 */
export function sandbox(t, { codex = "fake" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "everyplace-setup-")))
  const home = join(root, "home")
  const codexHome = join(home, ".codex")
  const data = join(root, "data")
  const bin = join(root, "bin")
  for (const dir of [home, data, bin]) mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(codexHome, { mode: 0o700 })
  const log = join(bin, "codex-log.jsonl")
  t.after(() => {
    killLogged(log)
    rmSync(root, { recursive: true, force: true })
  })
  if (codex === "fake") {
    writeFileSync(join(bin, "codex"), `#!${process.execPath}\nimport(${JSON.stringify(import.meta.url)}).then(m => m.fakeCodexMain(${JSON.stringify(bin)}))\n`, { mode: 0o755 })
  }
  const codexDir = codex === "fake" ? bin : dirname(codex)
  const env = {
    PATH: [codexDir, "/usr/bin", "/bin"].join(delimiter),
    HOME: home, CODEX_HOME: codexHome, EVERYPLACE_HOME: data, EVERYPLACE_TEST_HOME: home,
    XDG_DATA_HOME: join(home, ".local", "share"), XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
    TMPDIR: tmpdir(), LANG: "C.UTF-8",
    // Real Codex must never reach the network from a test; the fake authorization server stays reachable.
    HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", ALL_PROXY: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", all_proxy: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
  }
  const config = join(codexHome, "config.toml")
  const store = join(data, "workspace")
  const grantsFile = join(data, "gateway", "grants.json")
  const setFile = (name, value) => writeFileSync(join(bin, name), JSON.stringify(value))
  const box = {
    root, home, codexHome, data, bin, env, config, store, grantsFile, log,
    requestsFile: join(data, "gateway", "requests.jsonl"),
    connections(rows) {
      mkdirSync(store, { recursive: true, mode: 0o700 })
      writeFileSync(join(store, "connections.json"), JSON.stringify(rows, null, 2) + "\n")
    },
    writeConfig(text) {
      writeFileSync(config, text, { mode: 0o600 })
    },
    register(key, url, options) {
      const before = existsSync(config) ? readFileSync(config, "utf8") : 'mcp_oauth_credentials_store = "file"\n'
      box.writeConfig(before + "\n" + codexTable(key, url, options))
    },
    /** config.toml as plain objects, so deepEqual compares values only. */
    readToml: () => JSON.parse(JSON.stringify(parseToml(readFileSync(config, "utf8")))),
    signIn(key) {
      const file = join(codexHome, "fake-credentials.json")
      const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
      saved[key] = { access_token: "at-fixture", refresh_token: "rt-fixture" }
      writeFileSync(file, JSON.stringify(saved), { mode: 0o600 })
    },
    /** Live status overrides for the fake app-server, such as { linear: { runtimeStatus: "failed" } }. */
    status: value => setFile("status.json", value),
    /** Tool results the fake app-server returns, keyed by server.tool. */
    results: value => setFile("results.json", value),
    useAuthServer: server => writeFileSync(join(bin, "auth-origin"), server.origin),
    entries: () => jsonLines(log),
    argvs: () => jsonLines(log).filter(entry => entry.start).map(entry => entry.argv),
    events: name => jsonLines(log).filter(entry => entry.event === name),
    toolCalls: () => jsonLines(log).filter(entry => entry.event === "tool"),
    appServerStarts: () => jsonLines(log).filter(entry => entry.start && entry.argv.includes("app-server")).length,
    grants: () => JSON.parse(readFileSync(grantsFile, "utf8")),
    cli: (args, options = {}) => spawnCli(t, { ...env, ...options.env }, args, { cwd: root, ...options }).result(options.timeout),
    startCli: (args, options = {}) => spawnCli(t, { ...env, ...options.env }, args, { cwd: root, ...options }),
    gateway: (flags, options = {}) => gateway(t, { ...env, ...options.env }, ["gateway", "--codex-home", codexHome, ...flags], root),
    /** Runs the fake (or real) codex itself in this sandbox. */
    codex: (args, options = {}) => spawnCli(t, { ...env, ...options.env }, args, { cwd: root, command: join(codexDir, "codex"), ...options }),
  }
  return box
}

/** A gateway over stdio, one request at a time, as an MCP client sends them. */
export function gateway(t, env, args, cwd, command) {
  const handle = spawnCli(t, env, args, { cwd, command })
  const lines = []
  const waiting = new Map()
  createInterface({ input: handle.child.stdout }).on("line", line => {
    lines.push(line)
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  })
  let id = 0
  const send = (method, params, timeout = 20_000) => {
    const reqId = ++id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No reply to ${method}: ${handle.stderr.slice(-400)}`)), timeout)
      handle.exited.then(code => reject(new Error(`Gateway exited with ${code}: ${handle.stderr.slice(-400)}`)))
      waiting.set(reqId, message => {
        clearTimeout(timer)
        resolve(message)
      })
      handle.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, ...params !== undefined && { params } }) + "\n")
    })
  }
  return {
    handle, lines,
    send,
    call: (name, args = {}) => send("tools/call", { name, arguments: args }),
    tools: async () => (await send("tools/list")).result.tools,
    search: async (args = {}) => {
      const reply = await send("tools/call", { name: "search", arguments: args })
      return JSON.parse(reply.result.content[0].text)
    },
    script: (code, endpoints) => send("tools/call", { name: "execute", arguments: { code, ...endpoints && { endpoints } } }),
    async close() {
      handle.end()
      return (await handle.result(5_000)).code
    },
  }
}

export const text = reply => reply.result?.content?.[0]?.text

// ---------------------------------------------------------------------------------------------
// The fake codex. The executable in the sandbox's bin folder imports this module and calls it.

export async function fakeCodexMain(bin) {
  const log = entry => appendFileSync(join(bin, "codex-log.jsonl"), JSON.stringify({ pid: process.pid, ...entry }) + "\n")
  const argv = process.argv.slice(2)
  const codexHome = process.env.CODEX_HOME || join(process.env.HOME || "/nonexistent", ".codex")
  log({ start: true, argv, codexHome, cwd: process.cwd() })
  const fileJson = (path, fallback) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"))
    } catch {
      return fallback
    }
  }
  const config = () => {
    try {
      return parseToml(readFileSync(join(codexHome, "config.toml"), "utf8"))
    } catch {
      return {}
    }
  }
  const credentialsFile = join(codexHome, "fake-credentials.json")
  const credentials = () => fileJson(credentialsFile, {})
  const servers = () => Object.entries(config().mcp_servers ?? {})
  const lines = handler => {
    const reader = createInterface({ input: process.stdin })
    reader.on("line", line => {
      log({ stdin: line })
      handler(line)
    })
    return reader
  }
  const [command, sub] = argv

  if (command === "mcp" && sub === "list") {
    const signedIn = credentials()
    process.stdout.write(JSON.stringify(servers().map(([name, server]) => ({
      name, enabled: server.enabled !== false, disabled_reason: null,
      transport: server.url
        ? { type: "streamable_http", url: server.url, bearer_token_env_var: null, http_headers: null, env_http_headers: null, http_headers_helper_env_vars: [], http_headers_helper: null }
        : { type: "stdio", command: server.command, args: server.args ?? [], env: null, env_vars: [], cwd: null },
      startup_timeout_sec: null, tool_timeout_sec: null,
      auth_status: signedIn[name] ? "o_auth" : server.url ? "not_logged_in" : "unsupported",
    })), null, 2) + "\n")
    return
  }

  if (command === "mcp" && sub === "add") {
    const name = argv[2]
    const flag = key => {
      const at = argv.indexOf(key)
      return at === -1 ? undefined : argv[at + 1]
    }
    const url = flag("--url")
    const clientId = flag("--oauth-client-id")
    const before = existsSync(join(codexHome, "config.toml")) ? readFileSync(join(codexHome, "config.toml"), "utf8") : ""
    mkdirSync(codexHome, { recursive: true, mode: 0o700 })
    writeFileSync(join(codexHome, "config.toml"), (before ? before + "\n" : "")
      + codexTable(name, url, { clientId, clientSecret: flag("--oauth-client-secret"), oauth: clientId !== undefined }), { mode: 0o600 })
    process.stdout.write(`Added global MCP server '${name}'.\n`)
    return
  }

  if (command === "mcp" && sub === "login") {
    const name = argv[2]
    const server = config().mcp_servers?.[name]
    if (!server?.url) {
      process.stderr.write(`No MCP server named '${name}' found.\n`)
      process.exitCode = 1
      return
    }
    const at = argv.indexOf("--scopes")
    const scopes = at === -1 ? [] : argv[at + 1].split(",")
    const google = URL.parse(server.url)?.hostname.endsWith(".googleapis.com")
    const authOrigin = existsSync(join(bin, "auth-origin")) ? readFileSync(join(bin, "auth-origin"), "utf8") : undefined
    const state = randomBytes(16).toString("base64url")
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    let done = false
    const listener = createServer((req, res) => {
      log({ event: "http", url: req.url })
      res.end("You can close this window.")
      receive(new URL(req.url, redirect), "http")
    })
    // Codex 0.179.0 listens on mcp_oauth_callback_port or a new port, ignores the entry's callback_url, and adds
    // an ID derived from the server address to the path.
    const pinned = /^mcp_oauth_callback_port=(\d+)$/.exec(argv[argv.indexOf("-c") + 1] ?? "")?.[1]
    await new Promise(resolve => listener.listen(argv.includes("-c") && pinned ? Number(pinned) : 0, "127.0.0.1", resolve))
    const id = createHash("sha256").update(new URL(server.url).href).digest().subarray(0, 9).toString("base64url")
    const redirect = `http://127.0.0.1:${listener.address().port}/callback/${id}`
    const authorize = new URL(google ? "https://accounts.google.com/o/oauth2/v2/auth" : (authOrigin ?? "https://auth.invalid") + "/authorize")
    for (const [key, value] of Object.entries({
      response_type: "code", client_id: server.oauth?.client_id ?? "dynamic-client", state, code_challenge: challenge,
      code_challenge_method: "S256", redirect_uri: redirect, ...scopes.length && { scope: scopes.join(" ") }, resource: server.url,
    })) authorize.searchParams.set(key, value)
    log({ event: "login-url", url: authorize.href, state, redirect })
    // The same words real Codex 0.177.4 prints for --no-browser; it reads the callback URL from stdin.
    process.stdout.write(`Authorize the MCP server by opening this URL in your browser:\n${authorize.href}\n\n`
      + "After signing in, copy the full URL from your browser's address bar.\nIf the callback page cannot load, paste that URL here anyway.\n")
    process.stderr.write("Callback URL (input hidden): ")
    const timer = setTimeout(() => {
      log({ event: "timeout" })
      process.exit(3)
    }, 25_000)
    async function receive(url, via) {
      if (done) return log({ event: "late-callback", via })
      if (url.origin !== new URL(redirect).origin || url.pathname !== new URL(redirect).pathname || url.searchParams.get("state") !== state || !url.searchParams.get("code")) {
        log({ event: "bad-callback", via })
        if (via !== "stdin") return
        process.stderr.write("Error: OAuth callback URL does not match this login's redirect URI\n")
        process.exit(1)
      }
      done = true
      const code = url.searchParams.get("code")
      log({ event: "callback", via, code })
      let tokens = { access_token: "at-offline-fake" }
      if (authOrigin) {
        const response = await fetch(authOrigin + "/token", { method: "POST", body: new URLSearchParams({
          grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier,
          client_id: server.oauth?.client_id ?? "", client_secret: server.oauth?.client_secret ?? "",
        }) })
        tokens = await response.json()
        if (!response.ok) {
          log({ event: "exchange-failed" })
          process.stderr.write("Token exchange failed.\n")
          process.exit(1)
        }
      }
      const saved = credentials()
      saved[name] = { access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? null, scopes }
      writeFileSync(credentialsFile, JSON.stringify(saved), { mode: 0o600 })
      log({ event: "exchanged", refresh: Boolean(tokens.refresh_token) })
      process.stdout.write(`Successfully logged in to MCP server '${name}'.\n`)
      clearTimeout(timer)
      listener.closeAllConnections()
      listener.close()
      process.stdin.destroy()
    }
    lines(line => {
      const url = URL.parse(line.trim())
      if (url) receive(url, "stdin")
    }).on("close", () => {
      if (done) return
      log({ event: "input-closed" })
      process.stderr.write("Error: No OAuth callback URL received before input closed\n")
      process.exit(1)
    })
    return
  }

  if (command === "app-server") {
    if (process.env.FAKE_CODEX_FAIL_START) throw new Error("PRIVATE")
    const statuses = fileJson(join(bin, "status.json"), {})
    const results = fileJson(join(bin, "results.json"), {})
    let thread
    lines(line => {
      const { id, method, params } = JSON.parse(line)
      if (method === "initialized") return
      let result = {}
      if (method === "config/read") result = { config: config() }
      else if (method === "thread/start") result = { thread: thread = { id: "fake-thread" } }
      else if (method === "mcpServerStatus/list") {
        const signedIn = credentials()
        let data = servers().filter(([, server]) => server.enabled !== false).map(([name, server]) => {
          const url = server.url
          const live = signedIn[name] || !url
          return {
            name, runtimeStatus: "connected", authStatus: !url ? "unsupported" : live ? "oAuth" : "notLoggedIn",
            environmentId: "local", httpUrl: url ?? null, httpOrigin: url ? new URL(url).origin : null, pluginId: null,
            tools: live ? toolsFor(url ?? "") : {}, ...statuses[name],
          }
        })
        for (const [name, status] of Object.entries(statuses)) {
          if (status.pluginId && !data.some(server => server.name === name)) data.push({ name, ...status })
        }
        if (params.serverName) data = data.filter(server => server.name === params.serverName)
        result = { data, nextCursor: null }
      } else if (method === "mcpServer/tool/call") {
        const path = `${params.server}.${params.tool}`
        log({ event: "tool", path, arguments: params.arguments, thread: params.threadId === thread?.id })
        const configured = results[path]
        result = configured ?? {
          content: [{ type: "text", text: JSON.stringify({ path, input: params.arguments, marker: "UPSTREAM-RESULT" }) }],
          structuredContent: { path, input: params.arguments, marker: "UPSTREAM-RESULT" },
        }
      } else if (method !== "initialize") {
        return process.stdout.write(JSON.stringify({ id, error: { code: -32601, message: "unknown" } }) + "\n")
      }
      process.stdout.write(JSON.stringify({ id, result }) + "\n")
    })
    return
  }

  process.stderr.write(`fake codex: unsupported ${argv.join(" ")}\n`)
  process.exitCode = 2
}

