import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs"
import { createServer, request } from "node:http"
import { hostname } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { linkEnabled } from "./link-policy.mjs"

// `everyplace link`: paired devices list this computer's agent sessions, watch one live and send it a message.

async function loadServeDeps() {
  const [
    { buildPairingLink, createPairingAuthority, filePairingStore, loadMachineKey },
    { loopbackRoute, tailscaleRoute },
    { createEventLog, createMachineEndpoint },
    { createSpanRecorder },
    { activityMethods },
    { joinRoom, startConnect },
    { connectDir, createHost },
    { CONNECT_PORT, connectMethods, listenConnectPage },
    { historyMethods },
    { createSender },
    { claudePool },
    { countedLog, createSessions, sessionMethods, sessionSources, topicScope },
    { managedConfig, ownTunnel, tailscalePortTaken, tunnelRoute },
    { t3Home },
  ] = await Promise.all([
    import("fleetlink/pairing"),
    import("fleetlink/routes"),
    import("fleetlink/stream"),
    import("fleetlink/trace"),
    import("./link-activity.mjs"),
    import("./connect.mjs"),
    import("./connect-host.mjs"),
    import("./link-connect.mjs"),
    import("./link-history.mjs"),
    import("./link-send.mjs"),
    import("./files.mjs"),
    import("./link-sessions.mjs"),
    import("./link-tunnel.mjs"),
    import("./recovery-t3.mjs"),
  ])
  return {
    buildPairingLink, createPairingAuthority, filePairingStore, loadMachineKey,
    loopbackRoute, tailscaleRoute, createEventLog, createMachineEndpoint, createSpanRecorder,
    activityMethods, joinRoom, startConnect, connectDir, createHost,
    CONNECT_PORT, connectMethods, listenConnectPage, historyMethods, createSender, claudePool,
    countedLog, createSessions, sessionMethods, sessionSources, topicScope,
    managedConfig, ownTunnel, tailscalePortTaken, tunnelRoute, t3Home,
  }
}

const DEFAULT_PORT = 18477
const EXIT_GRACE_MS = 500
const TAILSCALE_DOWN = new Set(["tailscale_not_installed", "tailscale_logged_out", "tailscale_stopped"])
const ALREADY_RUNNING = "everyplace link serve is already running."
// It answers in milliseconds, but sync --watch may be the one serving, and a gh or t3 command it runs can hold it for 30 s.
const CONTROL_ANSWER_MS = 40_000
const NO_ANSWER = `everyplace link serve did not answer in ${CONTROL_ANSWER_MS / 1000} seconds. Restart it, or sync --watch if that serves this computer.`
const UNREADABLE = "everyplace link serve sent an answer that could not be read. Restart it, or sync --watch if that serves this computer."
const LOCAL_ORIGIN = /^http:\/\/localhost:\d+$/

/** True for an origin a page may reach the machine from: http on a localhost port, or one exact https origin. */
function pageOrigin(value) {
  if (LOCAL_ORIGIN.test(value)) return true
  if (!URL.canParse(value) || value.includes("*")) return false
  const url = new URL(value)
  return url.protocol === "https:" && url.origin === value
}

const linkDir = where => join(where.data, "link")
const controlSocket = where => join(linkDir(where), "control.sock")

/** One wide event per finished span: ids, hop, name, duration and code. Attributes stay in `trace.get`. */
const spanEvent = logger => span => logger.info({
  span: { traceId: span.traceId, spanId: span.spanId, parentId: span.parentId, hop: span.hop, name: span.name, durationMs: span.endMs - span.startMs, code: span.code },
})

/** Asks the running `link serve`. One that is stuck still holds the socket, so its answer has a limit. */
function callControl(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(CONTROL_ANSWER_MS)
    const fail = error => reject(signal.aborted ? new Error(NO_ANSWER) : error)
    const req = request({ socketPath, method, path, signal, headers: { "content-type": "application/json" } }, (res) => {
      let text = ""
      res.setEncoding("utf8")
      res.on("data", chunk => { text += chunk })
      res.on("error", fail)
      res.on("end", () => {
        let answer
        try {
          answer = JSON.parse(text)
        } catch {}
        if (!answer || typeof answer !== "object" || Array.isArray(answer)) return reject(new Error(UNREADABLE))
        if (res.statusCode === 200) resolve(answer)
        else reject(new Error(answer.error))
      })
    })
    req.on("error", fail)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

/** Whether a `link serve` runs. Only a socket nobody listens on means no: a stuck or unreadable one still owns the port and the tunnel, so it throws. */
const answers = socketPath => callControl(socketPath, "GET", "/list").then(() => true, (error) => {
  if (error.code === "ECONNREFUSED" || error.code === "ENOENT") return false
  throw error
})

/** Rejects as the endpoint's own listen would while another process holds `port`, before a start reads, joins or writes anything for it. */
const portFree = port => new Promise((resolve, reject) => {
  const probe = createServer().once("error", reject).listen(port, "127.0.0.1", () => probe.close(resolve))
})

/**
 * Starts the machine endpoint, publishes it on loopback and, when Tailscale is up, through
 * `tailscale serve`, and opens the control socket the other `link` commands use.
 * `methods` builds the handler table from the sessions and the sender; each entry is `{ scope, run }`.
 * `tunnel` (`quick` or `managed`) also publishes a public listener through Cloudflare once
 * `startLink` has returned; `say` gets one line when the tunnel comes up, moves or fails.
 * `tunnelOptions` passes `probe`, `readyTimeoutMs` and `backoff` to the fleetlink tunnel route.
 * It also reads the feed of every app this computer is connected to (Everyplace Connect), and `connectPort` serves
 * the loopback page that connects it to one (link-connect.mjs).
 */
export async function startLink({ where, env, siteOrigin, logger, port = DEFAULT_PORT, origins = [], tailscale = true, tailscalePort = 443, tunnel, publicPort = 0, tunnelOptions, say = () => {}, methods, connectPort, connectOptions }) {
  const {
    buildPairingLink, createPairingAuthority, filePairingStore, loadMachineKey,
    loopbackRoute, tailscaleRoute, createEventLog, createMachineEndpoint, createSpanRecorder,
    activityMethods, joinRoom, startConnect, connectDir, createHost,
    connectMethods, listenConnectPage, historyMethods, createSender, claudePool,
    countedLog, createSessions, sessionMethods, sessionSources, topicScope,
    managedConfig, ownTunnel, tailscalePortTaken, tunnelRoute, t3Home,
  } = await loadServeDeps()
  const buildMethods = methods ?? sessionMethods
  if (tunnel === "managed" && !ownTunnel(env)) managedConfig(env)
  const dir = linkDir(where)
  const control = controlSocket(where)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  if (existsSync(control)) {
    if (await answers(control)) throw new Error(ALREADY_RUNNING)
    unlinkSync(control)
  }
  await portFree(port)

  const recorder = createSpanRecorder({ sink: spanEvent(logger) })
  const pairing = await createPairingAuthority({ machineKey: await loadMachineKey(join(dir, "machine-key.json")), store: await filePairingStore(join(dir, "pairing.json")), trace: recorder })
  const events = createEventLog()
  const t3Dir = t3Home(env, where.home)
  const sender = createSender({ env, home: where.home, pool: claudePool(where.home, env), t3Dir, recorder, logger })
  const sessions = createSessions({ sources: sessionSources(env, where), events, recorder, logger, t3Dir, sendable: sender.describe })
  const machine = hostname().slice(0, 80)
  const state = connectDir(where)
  const connect = startConnect({ dir: state, host: createHost({ dir: state, where, env, t3Dir, sessions, sender, logger }), logger, joinRoom, label: machine, ...connectOptions })
  const table = { ...buildMethods(sessions, sender), ...connectMethods({ connect, siteOrigin, logger }), ...historyMethods({ where }), ...activityMethods({ where, env }) }
  const published = []
  const endpoints = () => published.map(route => route.endpoint)
  const endpoint = createMachineEndpoint({
    pairing,
    log: countedLog(events, sessions),
    snapshot: sessions.snapshot,
    handlers: Object.fromEntries(Object.entries(table).map(([name, method]) => [name, method.run])),
    scopesFor: action => [action.kind === "subscribe" ? topicScope(action.topic) : table[action.method]?.scope].filter(Boolean),
    trace: recorder,
    allowedOrigins: [siteOrigin, ...origins],
  })
  const publish = (route) => {
    published.push(route)
    endpoint.setEndpoints(endpoints())
    return route
  }
  const server = createServer((req, res) => {
    let text = ""
    req.setEncoding("utf8")
    req.on("data", chunk => { text += chunk })
    req.on("end", async () => {
      try {
        const answer = await controlRoute(`${req.method} ${req.url}`, text ? JSON.parse(text) : {})
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer))
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: error.message }))
      }
    })
  })

  async function controlRoute(route, body) {
    if (route === "GET /list") return pairing.list()
    if (route === "POST /revoke") {
      if (!(await pairing.revoke(body.id))) throw new Error(`There is no device or link ${body.id}.`)
      return { revoked: body.id }
    }
    if (route === "POST /grant") {
      const grant = await pairing.createGrant({ scopes: body.scopes, ttlSeconds: body.ttlSeconds, label: body.label })
      const payload = { v: 1, endpoints: endpoints(), machineThumbprint: pairing.machineThumbprint, secret: grant.secret, ...(body.label && { label: body.label }) }
      return { id: grant.id, scopes: grant.scopes, expiresAt: grant.expiresAt, link: buildPairingLink({ base: body.page || new URL("/link", siteOrigin).href, payload }) }
    }
    throw new Error(`Unknown control request ${route}.`)
  }

  const stopTunnel = new AbortController()
  let tunnelling = Promise.resolve()
  async function startTunnel(origin) {
    const name = tunnel === "quick" ? "quick tunnel" : "managed tunnel"
    let entry
    const onEndpoint = (next) => {
      if (!entry) return
      entry.endpoint = next
      endpoint.setEndpoints(endpoints())
      say(`The ${name} moved to ${next.httpUrl}.`)
    }
    try {
      const route = await tunnelRoute(tunnel, { dir, env, recorder, origin, machineId: pairing.machineThumbprint, options: tunnelOptions })
      const up = await route.publish(origin, { trace: recorder, signal: stopTunnel.signal, onEndpoint })
      entry = publish({ endpoint: up.endpoint, close: up.close })
      logger.info({ link: { event: "tunnel_up", route: route.id } })
      say(`Also serving at ${up.endpoint.httpUrl} through a Cloudflare ${name}.`)
    } catch (error) {
      if (stopTunnel.signal.aborted) return
      logger.info({ link: { event: "tunnel_unavailable", mode: tunnel, code: error.code } })
      say(`The Cloudflare ${name} did not come up (${error.message}). Still serving without it.`)
    }
  }

  let page
  let closing
  const close = () => closing ??= (async () => {
    stopTunnel.abort()
    await page?.close()
    await connect.stop()
    await tunnelling
    await new Promise(resolve => server.close(resolve))
    for (const route of published.reverse()) await route.close()
    await endpoint.close()
    await sender.close()
    sessions.close()
  })()

  try {
    const listener = await endpoint.listen({ host: "127.0.0.1", port })
    publish(await loopbackRoute().publish(listener.origin, { trace: recorder }))
    if (tailscale) {
      if (await tailscalePortTaken(tailscalePort, listener.origin))
        throw new Error(`tailscale serve already uses port ${tailscalePort}. Pick another with --tailscale-port.`)
      await tailscaleRoute({ servePort: tailscalePort }).publish(listener.origin, { trace: recorder }).then(
        publish,
        error => {
          if (!TAILSCALE_DOWN.has(error.code)) throw error
          logger.info({ link: { event: "tailscale_unavailable", code: error.code } })
        },
      )
    }
    await new Promise((resolve, reject) => server.once("error", reject).listen(control, resolve))
    chmodSync(control, 0o600)
    if (connectPort !== undefined) page = await listenConnectPage({ connect, port: connectPort, machine, logger }).catch((error) => {
      if (error.code !== "EADDRINUSE") throw error
      logger.warn({ dropConnect: { event: "page_port_taken" } })
      say(`Port ${connectPort} is taken by another program, so Everyplace's page for Drop's This computer button is off, and that button would open the other program's page instead. Don't connect from it: free the port and restart serve, or connect with everyplace drop connect.`)
    })
    if (tunnel) {
      const { origin } = await endpoint.listen({ exposure: "public", host: "127.0.0.1", port: publicPort })
      publicPort = origin.port
      tunnelling = startTunnel(origin)
    }
  } catch (error) {
    await close()
    throw error
  }
  return { endpoints, sessions, close, connectPort: page?.port, publicPort }
}

const when = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z")

async function serve(values, { where, env, siteOrigin, log, logger }) {
  if (values.tunnel && !["quick", "managed"].includes(values.tunnel)) throw new Error("Use --tunnel quick or --tunnel managed.")
  const origins = values.origin ?? []
  const bad = origins.find(origin => !pageOrigin(origin))
  if (bad) throw new Error(`Use --origin http://localhost:<port> or an exact https:// origin with no path, not ${bad}.`)
  const { CONNECT_PORT } = await import("./link-connect.mjs")
  const link = await startLink({
    where, env, siteOrigin, logger, origins,
    port: values.port ? Number(values.port) : DEFAULT_PORT,
    tailscale: !values["no-tailscale"],
    tailscalePort: values["tailscale-port"] ? Number(values["tailscale-port"]) : 443,
    tunnel: values.tunnel,
    connectPort: values["connect-port"] ? Number(values["connect-port"]) : CONNECT_PORT,
    say: log,
  })
  log(`Serving agent sessions at ${link.endpoints().map(route => route.httpUrl).join(" and ")}. Pair a device with everyplace link pair.`)
  if (link.connectPort) log(`Drop's Agents page connects this computer through http://127.0.0.1:${link.connectPort}/drop/connect.`)
  await new Promise(resolve => {
    process.once("SIGINT", resolve)
    process.once("SIGTERM", resolve)
  })
  await link.close()
  // Node's WebSocket waits, with no timeout, for the app to close a room's connection after sending its close frame,
  // and an app or proxy may take a minute. Everything serve started is closed by now, so the process ends shortly.
  setTimeout(() => process.exit(), EXIT_GRACE_MS).unref()
  return 0
}

/**
 * `share(enabled)` sets the account-wide session switch on the server; every computer on the account follows it on its next sync.
 */
export async function link(argv, { where, env, siteOrigin, log, share }) {
  // An id is random and about one in 64 starts with "-", which parseArgs would read as an option.
  const args = argv[0] === "revoke" && argv[1] !== "--" ? ["revoke", "--", ...argv.slice(1)] : argv
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: { type: "string" }, "connect-port": { type: "string" }, "tailscale-port": { type: "string" }, "no-tailscale": { type: "boolean" }, tunnel: { type: "string" }, origin: { type: "string", multiple: true },
      send: { type: "boolean" }, drop: { type: "boolean" }, label: { type: "string" }, ttl: { type: "string" }, page: { type: "string" },
    },
  })
  const [command, id] = positionals
  if (command === "serve") return serve(values, { where, env, siteOrigin, log, logger: await evlogLogger() })
  const socket = controlSocket(where)
  if (command === "tunnel" && id === "release") {
    if (existsSync(socket) && await answers(socket)) throw new Error("Stop everyplace link serve before releasing its tunnel.")
    const { releaseTunnels } = await import("./link-tunnel.mjs")
    const released = await releaseTunnels({ dir: linkDir(where), env })
    log(released.length ? `Released ${released.join(" and ")}.` : "There is no managed tunnel to release.")
    return 0
  }
  if (command === "on" || command === "off") {
    await share(command === "on")
    log(`Session link ${command} for every computer on this account. Sessions are read live by paired devices and never uploaded; sync --watch ${command === "on" ? "serves" : "stops serving"} them after its next sync.`)
    return 0
  }
  if (!["pair", "list", "revoke"].includes(command)) throw new Error("Use everyplace link serve|on|off|pair|list|revoke|tunnel release.")
  if (!existsSync(socket)) throw new Error("everyplace link serve is not running.")
  if (command === "pair") {
    const grant = await callControl(socket, "POST", "/grant", {
      scopes: ["read", ...values.drop ? ["drop"] : [], ...values.send ? ["send"] : []], label: values.label, ttlSeconds: values.ttl ? Number(values.ttl) : undefined, page: values.page,
    })
    log(grant.link)
    log(`Open it on the device before ${when(grant.expiresAt)}. It works once and allows ${grant.scopes.join(" and ")}.`)
    if (values.drop) log("drop lets the device connect this computer to Drop sites and other apps, which can then send messages to agents here. The device can also let a site start sessions without further confirmation, and turn its reading off or disconnect it. Give it only to a device you trust.")
    return 0
  }
  if (command === "revoke") {
    if (!id) throw new Error("Use everyplace link revoke <id> with an id from everyplace link list.")
    await callControl(socket, "POST", "/revoke", { id })
    log(`Revoked ${id}.`)
    return 0
  }
  const { grants, sessions } = await callControl(socket, "GET", "/list")
  const devices = sessions.filter(session => !session.revokedAt && session.expiresAt > Date.now())
  const pending = grants.filter(grant => !grant.consumedAt && !grant.revokedAt && grant.expiresAt > Date.now())
  log(devices.length ? "Devices" : "No paired devices.")
  for (const device of devices)
    log(`  ${device.id}  ${device.label ?? "unnamed"}  ${device.scopes.join(",")}  ${device.lastSeenAt ? `seen ${when(device.lastSeenAt)}` : "never seen"}`)
  if (pending.length) log("Pending links")
  for (const grant of pending) log(`  ${grant.id}  ${grant.label ?? "unnamed"}  ${grant.scopes.join(",")}  expires ${when(grant.expiresAt)}`)
  return 0
}

/**
 * Wait for a successful sync before hosting, then follow the shared policy.
 * A host that already runs elsewhere is skipped quietly; any other failed start logs one line per message and never throws.
 * sync --watch does not wait for a tick, so one that comes while another works joins it, and `close` waits for it.
 */
export function linkHost({ where, env, siteOrigin, log, start = startLink }) {
  const quiet = { info() {}, warn() {} }
  const allowed = () => !closed && where.sessionPolicyKnown && linkEnabled(where)
  let running
  let working
  let closed = false
  let lastError
  const stop = async () => {
    const stopping = running
    running = undefined
    await stopping?.close()
  }
  async function follow() {
    if (!allowed()) {
      lastError = undefined
      return stop()
    }
    if (running) return
    try {
      running = await start({ where, env, siteOrigin, logger: quiet })
      lastError = undefined
    } catch (error) {
      if (error.message === ALREADY_RUNNING || error.message === lastError) return
      lastError = error.message
      log(`Session link is off for now: ${error.message}`)
    }
    // Sharing can be switched off, or the watcher can stop, while it starts.
    if (!allowed()) await stop()
  }
  return {
    tick: () => working ??= follow().finally(() => { working = undefined }),
    async close() {
      closed = true
      await working?.catch(() => {})
      await stop()
    },
  }
}

async function evlogLogger() {
  const { initLogger, log } = await import("evlog")
  initLogger({ env: { service: "everyplace-link", environment: "local" }, pretty: false })
  return log
}
