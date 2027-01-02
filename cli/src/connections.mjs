import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { parse as parseToml } from "smol-toml"
import { locations } from "./agent-files.mjs"
import { isShown, liveFault, missingStep, registrationKeys, setupCommand, UNANSWERED } from "./connection-state.mjs"
import { isRecord } from "./files.mjs"
import { LANDINGFOLIO_MCP } from "./gateway-data.mjs"
import { jsonLines } from "./json-lines.mjs"

export const REQUEST_TIMEOUT_MS = 45_000
const STARTUP_WAIT_MS = 5_000
// How long one connection may take to report its status before the request goes on without it.
export const CONNECTION_WAIT_MS = 15_000
const DEFAULT_IDLE_MS = 60_000
const STATUS_CACHE_MS = 30_000
const BACKOFF_MS = [25, 50, 100, 200]

class CodexError extends Error {
  constructor(message, code, { unsent = false } = {}) {
    super(message)
    this.code = code
    this.unsent = unsent
  }
}

// Only the cause class is kept, because the error text can hold account details. Invalid params (-32602) is how a
// server refuses arguments before it runs the tool, so that text is kept for the gateway to screen and show.
function requestError({ code, message }) {
  if (/insufficient[ _]scope/i.test(message)) return new CodexError("Codex request failed", "CODEX_SCOPE")
  if (code !== -32602) return new CodexError("Codex request failed", "CODEX_RPC")
  return Object.assign(new CodexError("Codex request failed", "CODEX_INVALID"), { said: message })
}

export function fileStamp(path) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : ""
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")

// Codex also renews the ChatGPT tokens in auth.json, so only the account and the other settings count.
function accountStamp(file) {
  try {
    const { last_refresh: _at, tokens, ...auth } = JSON.parse(readFileSync(file, "utf8"))
    const { access_token: _access, refresh_token: _refresh, id_token: idToken, ...account } = tokens
    const { sub } = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString())
    return digest([auth, account, sub])
  } catch {
    return fileStamp(file)
  }
}

// Codex rewrites .credentials.json each time it renews a token. `identity` changes only when config.toml, the ChatGPT
// account or the list of sign-ins does, so a renewal doesn't look like a changed home. `servers` has the saved tokens of
// each server as hashes. A new `grant` is a renewal that replaced the refresh token or a new sign-in with the same client.
export function signInStamp(home) {
  const saved = join(home, ".credentials.json")
  let signIns = fileStamp(saved)
  const servers = {}
  try {
    const rows = JSON.parse(readFileSync(saved, "utf8"))
    if (!isRecord(rows) || !Object.values(rows).every(row => isRecord(row) && typeof row.server_name === "string"))
      throw new TypeError("Unknown credential format")
    signIns = JSON.stringify(Object.keys(rows).sort().map(key => {
      const row = rows[key]
      const scopes = Array.isArray(row.scopes) ? row.scopes.toSorted() : row.scopes
      const name = row.server_name.replace(/^local:/, "")
      const { token, grant } = servers[name] ?? {}
      servers[name] = {
        token: digest([token, row.access_token, row.refresh_token]),
        grant: digest([grant, row.refresh_token ?? row.access_token]),
      }
      return [key, row.server_name, row.server_url, row.issuer, row.client_id, row.account_id, row.grant_id, scopes]
    }))
  } catch {}
  return { identity: [fileStamp(join(home, "config.toml")), accountStamp(join(home, "auth.json")), signIns].join("|"), servers }
}

function usesFileCredentials(home) {
  try {
    const config = parseToml(readFileSync(join(home, "config.toml"), "utf8"), { integersAsBigInt: "asNeeded" })
    return config.mcp_oauth_credentials_store === "file"
  } catch {
    return false
  }
}

// Codex probes public HTTP endpoints for OAuth metadata on every status request.
// Only skip that work on a catalog thread when none of its servers needs stored OAuth.
export const publicDocs = "https://vitehub.dev/mcp"
function publicCatalog(config, aliases) {
  const servers = config?.mcp_servers
  if (!servers || config.mcp_oauth_credentials_store !== "auto") return
  const endpoints = new Map()
  for (const [name, server] of Object.entries(servers)) {
    if (server.enabled === false) continue
    if (server.auth || server.oauth || server.oauth_resource || server.scopes) return
    if (server.required && !aliases.has(name)) return
    if (server.command && !server.url) {
      endpoints.set(name, null)
      continue
    }
    if (server.url === publicDocs) {
      if (server.http_headers || server.env_http_headers || server.bearer_token_env_var || server.http_headers_helper) return
    } else if (server.url !== LANDINGFOLIO_MCP || !server.http_headers_helper) return
    endpoints.set(name, server.url)
  }
  const selected = [...aliases]
  if (selected.every(name => endpoints.has(name)) && selected.some(name => endpoints.get(name) === publicDocs))
    return endpoints
}

function useTargetedSet(waitFor, waitForSet) {
  return waitFor === undefined && waitForSet !== undefined && waitForSet.size > 0
}

// An ephemeral thread starts Codex's configured MCP clients. Never start a turn or answer approvals.
async function openCodexMcp(env, cwd, { overrides = [], deadline, startupWaitMs = STARTUP_WAIT_MS, connectionWaitMs = CONNECTION_WAIT_MS, docsAliases, search }) {
  const child = spawn("codex", [...overrides, "app-server", "--stdio"], {
    env, cwd, stdio: ["pipe", "pipe", "ignore"],
  })
  await once(child, "spawn")
  const exited = once(child, "exit")
  exited.catch(() => {})

  let dead = false
  let closing = null
  const pending = new Map()
  const reader = jsonLines(child.stdout)

  function failPending(message, code) {
    dead = true
    const error = new CodexError(message, code)
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  child.stdin.on("error", () => {
    failPending("Missing Codex response", "CODEX_TRANSPORT")
    child.kill("SIGKILL")
  })
  reader.on("close", () => failPending("Missing Codex response", "CODEX_TRANSPORT"))
  child.once("exit", () => failPending("Missing Codex response", "CODEX_TRANSPORT"))
  child.once("error", () => failPending("Missing Codex response", "CODEX_TRANSPORT"))

  reader.on("line", line => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      failPending("Invalid Codex response", "CODEX_TRANSPORT")
      return
    }
    if (message.method !== undefined || message.id === undefined) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(requestError(message.error))
    else entry.resolve(message.result)
  })

  let id = 0
  const send = message => child.stdin.write(JSON.stringify(message) + "\n")

  function request(method, params, requestDeadline) {
    if (dead) return Promise.reject(new CodexError("Missing Codex response", "CODEX_TRANSPORT", { unsent: true }))
    const remaining = requestDeadline - performance.now()
    if (remaining <= 0) return Promise.reject(new CodexError("Codex request timed out", "CODEX_TIMEOUT", { unsent: true }))
    const reqId = ++id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId)
        reject(new CodexError("Codex request timed out", "CODEX_TIMEOUT"))
      }, remaining)
      timer.unref?.()
      pending.set(reqId, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      send({ id: reqId, method, params })
    })
  }

  function close({ force = false } = {}) {
    if (closing) return closing
    failPending("Codex session closed", "CODEX_TRANSPORT")
    reader.close()
    child.stdin.end()
    if (child.exitCode !== null || child.signalCode !== null) {
      closing = Promise.resolve()
      return closing
    }
    if (force) child.kill("SIGTERM")
    closing = new Promise(resolve => {
      const timer = setTimeout(() => child.kill("SIGKILL"), force ? 200 : 1500)
      timer.unref?.()
      exited.then(() => { clearTimeout(timer); resolve() })
    })
    return closing
  }

  let thread, endpoints
  try {
    await request("initialize", { clientInfo: { name: "everyplace", version: "1.0" }, capabilities: { experimentalApi: true } }, deadline)
    send({ method: "initialized", params: {} })
    if (search && docsAliases) endpoints = publicCatalog((await request("config/read", { cwd }, deadline)).config, docsAliases)
    let config
    if (search && endpoints) {
      config = { mcp_oauth_credentials_store: "disabled", "features.shell_snapshot": false }
      for (const [name, url] of endpoints) {
        if (url === LANDINGFOLIO_MCP && !docsAliases.has(name) && /^[a-z0-9_-]+$/i.test(name))
          config[`mcp_servers.${name}.enabled`] = false
      }
    }
    ;({ thread } = await request("thread/start", {
      config,
      ephemeral: true, cwd, approvalPolicy: "never", sandbox: "read-only",
    }, deadline))
  } catch (error) {
    await close({ force: true })
    throw error
  }

  async function snapshot(serverName, requestDeadline) {
    const servers = []
    const seen = new Set()
    let cursor
    do {
      const page = await request("mcpServerStatus/list", {
        threadId: thread.id, serverName, detail: "toolsAndAuthOnly", cursor,
      }, requestDeadline)
      if (!Array.isArray(page?.data) || page.data.some(server => typeof server?.name !== "string"))
        throw new CodexError("Invalid server status page", "CODEX_RPC")
      cursor = page.nextCursor
      if (cursor != null) {
        if (typeof cursor !== "string" || seen.has(cursor))
          throw new CodexError("Invalid server status cursor", "CODEX_RPC")
        seen.add(cursor)
      }
      servers.push(...page.data)
    } while (cursor)
    if (search && endpoints && servers.some(server => docsAliases.has(server.name)
        && (server.pluginId != null || endpoints.get(server.name) !== server.httpUrl))) {
      throw new Error("MCP registration changed during search")
    }
    return servers
  }

  const inFlight = new Map()

  // Codex answers for a connection once it has started and its sign-in is checked, which can take longer than every
  // other connection together. Each one is asked on its own, so a slow one is left out and named instead of failing all.
  async function ask(alias, deadline, previous, partial, fresh = false) {
    const limit = performance.now() + connectionWaitMs
    if (fresh) inFlight.delete(alias)
    const coalesce = !fresh && !previous
    let promise = coalesce ? inFlight.get(alias) : undefined
    if (!promise) {
      const run = snapshot(alias, Math.min(deadline, limit)).then(rows => rows.filter(server => server.name === alias))
      if (coalesce) {
        inFlight.set(alias, run)
        run.finally(() => {
          if (inFlight.get(alias) === run) inFlight.delete(alias)
        }).catch(() => {})
      }
      promise = run
    }
    try {
      return await promise
    } catch (error) {
      if (["CODEX_RPC", "CODEX_INVALID", "CODEX_SCOPE"].includes(error?.code)) {
        if (partial) return [{ name: alias, runtimeStatus: "connected", toolsError: true }]
        throw Object.assign(error, { alias })
      }
      if (error?.code !== "CODEX_TIMEOUT") throw error
      if (limit > deadline) {
        if (previous) return previous.filter(server => server.name === alias)
        throw error
      }
      return [{ name: alias, runtimeStatus: UNANSWERED }]
    }
  }

  async function listServers({ waitFor, waitForSet, deadline: reqDeadline, partial, fresh = false }) {
    // An unfiltered status request waits on authentication for servers outside the grants.
    const aliases = waitFor !== undefined ? [waitFor] : useTargetedSet(waitFor, waitForSet) ? [...waitForSet] : undefined
    const list = aliases
      ? async (deadline, names = aliases, previous) => (await Promise.all(names.map(alias => ask(alias, deadline, previous, partial, fresh)))).flat()
      : deadline => snapshot(undefined, deadline)
    let servers = await list(reqDeadline)
    const starting = () => aliases || !waitForSet ? servers.filter(server => server.runtimeStatus === "starting").map(server => server.name) : []
    const startupDeadline = Math.min(reqDeadline, performance.now() + startupWaitMs)
    let attempt = 0
    for (let names = starting(); names.length; names = starting()) {
      const remaining = startupDeadline - performance.now()
      if (remaining <= 0) break
      const waitMs = Math.min(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)], remaining)
      await delay(waitMs)
      if (performance.now() >= startupDeadline) break
      try {
        // Only the connections still starting are asked again, so one that already answered keeps its answer.
        const again = await list(startupDeadline, names, startupDeadline < reqDeadline ? servers : undefined)
        servers = aliases ? [...servers.filter(server => !names.includes(server.name)), ...again] : again
      } catch (error) {
        if (error?.code === "CODEX_TIMEOUT" && performance.now() < reqDeadline) break
        throw error
      }
    }
    return servers
  }

  const callTool = (server, tool, args, reqDeadline) => request("mcpServer/tool/call", {
    threadId: thread.id, server: server.name, environmentId: server.environmentId, tool, arguments: args,
  }, reqDeadline)

  const publicSearch = Boolean(search && endpoints)
  return {
    get dead() { return dead },
    publicSearch,
    inFlight,
    canServe: (nextSearch, requirePublic = false) => (!publicSearch || nextSearch) && (!requirePublic || publicSearch),
    listServers,
    callTool,
    close,
  }
}

export function createCodexMcpSession(env, cwd, {
  docsAliases, overrides = [], idleMs = DEFAULT_IDLE_MS, timeoutMs = REQUEST_TIMEOUT_MS, startupWaitMs = STARTUP_WAIT_MS,
  connectionWaitMs = CONNECTION_WAIT_MS,
} = {}) {
  const home = locations("codex", env?.HOME || homedir(), env ?? {}, cwd).home
  const unanswered = new Set()
  const retries = new Map()
  let stampSeen
  // Requests may overlap. `users` counts the requests on a connection, and one that stops being `current` closes with its last.
  let current = null
  let opening = null
  let idleTimer = null
  let closed = false
  const closing = new Set()
  const holding = new Set()

  function trackClose(promise) {
    const tracked = promise.catch(() => {}).finally(() => closing.delete(tracked))
    closing.add(tracked)
    return tracked
  }

  function clearIdle() {
    if (!idleTimer) return
    clearTimeout(idleTimer)
    idleTimer = null
  }

  function armIdle() {
    clearIdle()
    if (closed || !current || current.users || idleMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      void retire(current)
    }, idleMs)
    idleTimer.unref?.()
  }

  const shut = (state, options) => trackClose(state.conn.close(options)).then(() => {
    holding.delete(state)
    state.finish()
  })

  // Stops `state` from serving new requests. It closes now when no request is on it or when `force` is set.
  async function retire(state, options, { wait = true } = {}) {
    if (!state) return
    if (current === state) {
      clearIdle()
      current = null
    }
    if (state.users && !options?.force) return
    const promise = shut(state, options)
    if (wait) await promise
  }

  // A request that timed out must not stop the ones still running on its connection, so only the last one forces the close.
  async function drop(state, { force = false } = {}) {
    state.users--
    await retire(state, { force: force && !state.users })
  }

  function release(state) {
    if (--state.users) return
    if (state === current) armIdle()
    else void shut(state)
  }

  // Auto storage can use the OS keyring. A thread starts clients even for aliases
  // omitted from a targeted status request, so unseen aliases need a fresh child too.
  function canReuse({ conn, fileCredentials, reusable, servers }, waitFor, waitForSet, search, broad) {
    // A public catalog thread must never serve a read or a prompt.
    // A live reusable non-public thread can still serve search without tearing down for a public-only child.
    if (!conn.canServe(search, false)) return false
    if (fileCredentials) return true
    const available = alias => reusable.has(alias) || (search && broad && unanswered.has(alias) && Boolean(servers.get(alias)?.loading))
    if (waitFor !== undefined) return available(waitFor)
    return waitForSet !== undefined && [...waitForSet].every(available)
  }

  // A new refresh token can be a renewal or a sign-in to another account, so no request for that server uses the sign-in
  // from before it. Codex can also be left with an old access token, and not every server says that a call failed for its
  // sign-in, so any failed call counts once the token changes.
  function outdated({ signIns, failing }, servers, waitFor, waitForSet) {
    return [...waitFor === undefined ? waitForSet ?? [] : [waitFor]].some(name =>
      (failing.has(name) && signIns[name]?.token !== servers[name]?.token)
      || signIns[name]?.grant !== servers[name]?.grant)
  }

  // Requests that arrive together on a closed session wait for one start, which is as fresh for each of them as its own.
  async function ensure(deadline, waitFor, waitForSet, search, publicOnly, broad) {
    for (;;) {
      const { identity: stamp, servers: signIns } = signInStamp(home)
      if (stampSeen !== stamp) {
        unanswered.clear()
        retries.clear()
        stampSeen = stamp
      }
      if (current && (current.conn.dead || current.stamp !== stamp
        || outdated(current, signIns, waitFor, waitForSet) || !canReuse(current, waitFor, waitForSet, search, broad))) {
        void retire(current, undefined, { wait: false })
      }
      if (current) {
        current.users++
        return { state: current, reused: true }
      }
      if (!opening) {
        const start = { stamp, search, waiters: 0 }
        start.promise = openCodexMcp(env, cwd, { overrides, deadline, startupWaitMs, connectionWaitMs, docsAliases, search }).then(async conn => {
          if (opening === start) opening = null
          if (closed) {
            await conn.close({ force: true })
            throw new CodexError("Codex session closed", "CODEX_TRANSPORT")
          }
          void retire(current, undefined, { wait: false })
          const state = { conn, stamp, signIns, failing: new Set(), fileCredentials: !overrides.length && usesFileCredentials(home), reusable: new Set(), servers: new Map(), inFlight: conn.inFlight, users: start.waiters }
          state.done = new Promise(resolve => { state.finish = resolve })
          holding.add(state)
          current = state
          return state
        }, error => {
          if (opening === start) opening = null
          throw error
        })
        opening = start
      }
      // The start counts its waiters, so a request that arrives right after it cannot close the connection under them.
      const start = opening
      start.waiters++
      const state = await start.promise
      // A start for the same settings and kind of request gives what this request's own start would have given.
      if (start.stamp === stamp && !outdated(state, signIns, waitFor, waitForSet) && (start.search === search || state.conn.canServe(search, publicOnly))) return { state, reused: false }
      release(state)
    }
  }

  function recordStatus(state, servers, waitFor, waitForSet) {
    for (const server of servers) if (liveFault(server) === "sign-in") state.failing.add(server.name)
    if (state === current) {
      if (waitFor !== undefined) unanswered.delete(waitFor)
      else if (waitForSet) for (const name of waitForSet) unanswered.delete(name)
      for (const server of servers) {
        if (server.runtimeStatus === UNANSWERED) unanswered.add(server.name)
      }
    }
    if (state.fileCredentials) return
    const targeted = waitFor !== undefined || useTargetedSet(waitFor, waitForSet)
    const reusableSeen = new Set()
    const nonReusable = new Set()
    for (const server of servers) {
      if (server.authStatus === "bearerToken" || server.authStatus === "unsupported") reusableSeen.add(server.name)
      else nonReusable.add(server.name)
    }
    if (!targeted) {
      state.reusable.clear()
      for (const name of reusableSeen) {
        if (!nonReusable.has(name)) state.reusable.add(name)
      }
      return
    }
    const aliases = waitFor !== undefined ? [waitFor] : waitForSet
    for (const alias of aliases) {
      if (reusableSeen.has(alias) && !nonReusable.has(alias)) state.reusable.add(alias)
      else state.reusable.delete(alias)
    }
  }

  function readCachedServers(state, aliases) {
    const now = Date.now()
    const cached = []
    const missing = []
    for (const alias of aliases) {
      const entry = state.servers.get(alias)
      if (entry && entry.expires > now) cached.push(entry.server)
      else {
        if (entry && !entry.loading) state.servers.delete(alias)
        missing.push(alias)
      }
    }
    return { cached, missing }
  }

  function recordCachedServers(state, servers, aliases) {
    if (state.conn.publicSearch) return
    const counts = new Map()
    for (const server of servers) counts.set(server.name, (counts.get(server.name) ?? 0) + 1)
    const expires = Date.now() + STATUS_CACHE_MS
    const seen = new Set()
    for (const server of servers) {
      seen.add(server.name)
      if (counts.get(server.name) === 1 && !liveFault(server)) state.servers.set(server.name, { server, expires })
      else state.servers.delete(server.name)
    }
    if (aliases) {
      for (const alias of aliases) {
        if (!seen.has(alias)) state.servers.delete(alias)
      }
    }
  }

  // The only hit might be in a slow description. Give each connection its full
  // wait once, then keep reporting the timeout while a retry runs.
  async function discover(state, names, deadline, cached, hasMatch) {
    // A cached hit needs no wait when every other connection already timed out and its retry is running.
    // Whoever started the retry records the answer, so a later search sees it.
    if (cached.length && names.every(name => unanswered.has(name) && state.servers.get(name)?.loading) && hasMatch?.(cached))
      return names.map(name => ({ name, runtimeStatus: UNANSWERED }))
    const answers = new Map()
    let wake
    const all = Promise.all(names.map(async name => {
      if (unanswered.has(name)) answers.set(name, [{ name, runtimeStatus: UNANSWERED }])
      // Another alias may require a fresh keyring lookup. Let the original
      // probe finish, but never transfer its catalog to a different child.
      const retry = unanswered.has(name) && retries.get(name)
      let loading = state.servers.get(name)?.loading
      if (retry && retry !== loading) return
      const joinedRetry = Boolean(retry)
      const ownsRetry = !loading && !state.fileCredentials && unanswered.has(name)
      if (!loading) {
        loading = state.conn.listServers({ waitFor: name, deadline, partial: true })
        state.reusable.delete(name)
        state.servers.set(name, { loading })
        if (ownsRetry) {
          retries.set(name, loading)
          state.users++
        }
      }
      try {
        const rows = await loading
        if (ownsRetry && retries.get(name) === loading && !rows.some(row => row.runtimeStatus === UNANSWERED))
          unanswered.delete(name)
        // A write or invalidation may have removed the request before it finished.
        if (state.servers.get(name)?.loading === loading) {
          recordStatus(state, rows, name)
          recordCachedServers(state, rows, [name])
        }
        // A joined search may only see a verified reusable catalog.
        if (joinedRetry && !state.reusable.has(name)) return
        answers.set(name, rows)
        wake?.()
      } finally {
        if (state.servers.get(name)?.loading === loading) state.servers.delete(name)
        if (ownsRetry) {
          if (retries.get(name) === loading) retries.delete(name)
          release(state)
        }
      }
    }))
    await Promise.race([all, delay(100, undefined, { ref: false })])
    while (answers.size < names.length && !hasMatch?.([...cached, ...Array.from(answers.values()).flat()])) {
      await Promise.race([all, new Promise(resolve => { wake = resolve })])
    }
    // A repeat miss can return while every probe is still pending.
    if (!cached.length && names.some(name => state.servers.get(name)?.loading)) {
      void all.then(() => {
        if (state === current && !state.servers.size
          && names.every(name => answers.get(name)?.[0]?.runtimeStatus === UNANSWERED))
          void retire(state, { force: !state.users }, { wait: false })
      }, () => {})
    }
    return names.flatMap(name => answers.get(name) ?? [{ name, runtimeStatus: "loading" }])
  }

  async function use(callback, { waitFor, waitForSet, hasMatch, broad = false, search = false, publicOnly = false, fresh = false } = {}) {
    if (closed) throw new CodexError("Codex session closed", "CODEX_TRANSPORT")
    clearIdle()
    const deadline = performance.now() + timeoutMs
    let pendingCalls = 0
    let { state, reused } = await ensure(deadline, waitFor, waitForSet, search, publicOnly, broad)
    const aliases = waitFor !== undefined ? [waitFor] : useTargetedSet(waitFor, waitForSet) ? [...waitForSet] : undefined
    let servers
    try {
      let { cached, missing } = reused && !fresh && !state.conn.publicSearch && aliases
        ? readCachedServers(state, aliases)
        : { cached: [], missing: aliases }
      let fetched = []
      const targetFor = names => names === undefined
        ? { waitFor, waitForSet }
        : names.length === 1 ? { waitFor: names[0] } : { waitForSet: new Set(names) }
      let discovering
      const list = () => {
        discovering = (hasMatch && !state.conn.publicSearch) || (broad && missing?.some(name => unanswered.has(name)))
        if (discovering) return discover(state, missing, deadline, cached, state.conn.publicSearch ? undefined : hasMatch)
        return state.conn.listServers({ ...targetFor(cached.length ? missing : undefined), deadline, partial: search, fresh })
      }
      try {
        if (!cached.length || missing.length) {
          fetched = await list()
        }
        servers = cached.length ? [...cached, ...fetched] : fetched
      } catch (error) {
        const retryable = reused && error?.code === "CODEX_TRANSPORT"
        const failed = state
        state = null
        await drop(failed, { force: error?.code === "CODEX_TIMEOUT" })
        if (!retryable) throw error
        ;({ state } = await ensure(deadline, waitFor, waitForSet, search, publicOnly, broad))
        cached = []
        missing = aliases
        fetched = await list()
        servers = fetched
      }
      // A connection that fails to start stays failed for as long as its Codex thread lives, so a call to it starts a new one.
      if (reused && !search && fetched.some(server => liveFault(server) === "failed")) {
        const failed = state
        state = null
        await drop(failed)
        ;({ state } = await ensure(deadline, waitFor, waitForSet, search, publicOnly, broad))
        cached = []
        missing = aliases
        fetched = await state.conn.listServers({ waitFor, waitForSet, deadline, fresh })
        servers = fetched
      }
      if (!cached.length || missing.length) {
        // Discovery records auth per response, including those arriving after a partial result.
        if (!discovering) {
          const fetchedTarget = targetFor(cached.length ? missing : undefined)
          recordStatus(state, fetched, fetchedTarget.waitFor, fetchedTarget.waitForSet)
        }
        if (fresh) {
          for (const alias of aliases ?? servers.map(server => server.name)) state.servers.delete(alias)
        } else if (!discovering) {
          recordCachedServers(state, fetched, cached.length ? missing : aliases)
        }
      }
      // When no connection answered, Codex itself may be stuck, so the next request starts a new one.
      if (servers.length && servers.every(server => server.runtimeStatus === UNANSWERED && !state.servers.get(server.name)?.loading))
        void retire(state, { force: state.users === 1 }, { wait: false })
      const { conn } = state
      if (search) return await callback(servers, undefined, conn.publicSearch)
      const currentState = state
      return await callback(servers, async (server, tool, args) => {
        pendingCalls++
        try {
          const result = await conn.callTool(server, tool, args, deadline)
          if (result?.isError) currentState.failing.add(server.name)
          else currentState.failing.delete(server.name)
          if (result?.isError || fresh) currentState.servers.delete(server.name)
          return result
        } catch (error) {
          currentState.failing.add(server.name)
          currentState.servers.delete(server.name)
          throw error
        } finally {
          pendingCalls--
        }
      }, undefined, alias => currentState.servers.delete(alias))
    } catch (error) {
      if (state && (state.conn.dead || error?.code === "CODEX_TIMEOUT" || error?.code === "CODEX_TRANSPORT")) {
        const failed = state
        state = null
        await drop(failed, { force: error?.code === "CODEX_TIMEOUT" })
      } else if (state && aliases) {
        for (const alias of aliases) state.servers.delete(alias)
      }
      throw error
    } finally {
      // A script deadline can end the callback before Codex reports its own timeout.
      if (state && pendingCalls) void drop(state, { force: true })
      else if (state?.conn.dead) await drop(state)
      else if (state) release(state)
    }
  }

  async function close(options) {
    closed = true
    clearIdle()
    for (const state of holding) void retire(state, options, { wait: false })
    while (closing.size || holding.size) await Promise.all([...closing, ...Array.from(holding, state => state.done)])
  }

  return { use, close }
}

export async function withCodexMcp(env, cwd, use, {
  overrides = [], waitFor, waitForSet, deferClose, timeoutMs = REQUEST_TIMEOUT_MS, startupWaitMs = STARTUP_WAIT_MS,
} = {}) {
  const deadline = performance.now() + timeoutMs
  const conn = await openCodexMcp(env, cwd, { overrides, deadline, startupWaitMs })
  let timedOut = false
  try {
    const servers = await conn.listServers({ waitFor, waitForSet, deadline })
    return await use(servers, (server, tool, args) => conn.callTool(server, tool, args, deadline))
  } catch (error) {
    timedOut = error?.code === "CODEX_TIMEOUT"
    throw error
  } finally {
    const closed = conn.close({ force: timedOut })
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
  return isShown(name) ? name : "[hidden]"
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

const liveOf = new WeakMap()

// One read per product that needs the level it proves. Google answers tools/list without sign-in,
// so a discovered server says nothing about whether this token may read.
const READ_PROBES = {
  "calendarmcp.googleapis.com": { tool: "list_events", args: { calendarId: "primary", pageSize: 1 } },
  "gmailmcp.googleapis.com": { tool: "search_threads", args: { query: "newer_than:1d", pageSize: 1 } },
  "searchconsole.googleapis.com": { tool: "sites_list", args: {} },
}

function describe(name, server, live, url, key) {
  const auth = live ? live.authStatus : configuredAuth.get(server?.auth_status)
  const tools = Object.keys(live?.tools ?? {}).length
  const executor = url
    ? isExecutorUrl(url)
    : basename(server.transport?.command ?? "") === "executor"
  const row = {
    origin: name ? "workspace" : "local",
    name: label(name ?? server.name),
    server: server ? label(server.name) : null,
    status: status(server, live, tools, auth),
    auth: authStates.has(auth) ? auth : "unknown",
    tools, executor,
  }
  const missing = missingStep({ key: server?.name, live, authStatus: auth, enabled: server?.enabled })
  // The step `connection` points at this command, so it has no next one here.
  const next = missing && missing !== "connection" && setupCommand(missing, server?.name ?? key)
  if (next) row.next = next
  liveOf.set(row, { live, host: url?.hostname })
  return row
}

/** Adds `access` to each row with a read to try, "unknown" when nothing was proven. Returns whether a tool was called. */
async function probe(rows, call) {
  const tasks = []
  for (const row of rows) {
    const { live, host } = liveOf.get(row)
    const read = READ_PROBES[host]
    if (row.status !== "discovered" || !read) continue
    row.access = "unknown"
    const { readOnlyHint, destructiveHint } = live.tools?.[read.tool]?.annotations ?? {}
    if (readOnlyHint !== true || destructiveHint) continue
    tasks.push((async () => {
      try {
        const result = await call(live, read.tool, read.args)
        if (result?.isError) row.access = "none"
        else if (Array.isArray(result?.content)) row.access = "read"
      } catch {
        // A timeout, a lost app-server or an error from Codex itself says nothing about the token.
      }
    })())
  }
  await Promise.all(tasks)
  return tasks.length > 0
}

function compare(workspace, configured, runtime) {
  const seen = new Set()
  const byName = new Map()
  for (const server of configured) if (!byName.has(server.name)) byName.set(server.name, server)
  const servers = runtime.map(live => {
    const server = byName.get(live.name)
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
  const byUrl = Map.groupBy(servers, entry => entry.url?.href)
  const byHint = new Map()
  for (const entry of servers) if (entry.hint && !byHint.has(entry.hint.href)) byHint.set(entry.hint.href, entry)
  const matches = new Set()
  const connections = []
  const names = workspace.map(row => row.name)
  const addKey = registrationKeys(names, byName)
  for (const { name, url } of workspace) {
    const target = new URL(url)
    const registrations = byUrl.get(target.href) ?? []
    if (!registrations.length) {
      connections.push(describe(name, byHint.get(target.href)?.server, null, target, addKey(name)))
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

export async function checkConnections(store, env, log, json, probing = false, { startupWaitMs = STARTUP_WAIT_MS } = {}) {
  let workspace
  try {
    workspace = JSON.parse(readFileSync(join(store, "connections.json"), "utf8"))
    if (!Array.isArray(workspace) || workspace.some(row => typeof row.name !== "string" || !row.name || !URL.canParse(row.url))) throw new Error()
  } catch {
    throw new Error("Cannot read connections.json. Sync this profile first.")
  }
  let report
  try {
    const cwd = process.cwd()
    const configuredServers = configuredMcpServers(env, cwd)
    configuredServers.catch(() => {})
    report = await withCodexMcp(env, cwd, async (runtime, call) => {
      const found = compare(workspace, await configuredServers, runtime)
      if (probing) found.toolsCalled = await probe(found.connections, call)
      return found
    }, { startupWaitMs })
  } catch {
    throw new Error("Cannot check MCP servers. Check Codex and the selected CODEX_HOME.")
  }
  if (json) log(JSON.stringify(report, null, 2))
  else {
    for (const row of report.connections) {
      const alias = row.server && row.server !== row.name ? ` (${row.server})` : ""
      log(`${row.origin} · ${row.name}${alias} · ${row.status} · auth ${row.auth} · ${row.tools} tools${row.executor ? " · Executor" : ""}${row.access ? ` · access ${row.access}` : ""}`)
      if (row.next) log(`  next: ${row.next}`)
    }
    if (!report.toolsCalled) log("No tools were called. Verify access with check --probe or a read in Codex.")
  }
  return report.executor || report.connections.some(row => row.status !== "discovered" || (row.access && row.access !== "read")) ? 2 : 0
}
