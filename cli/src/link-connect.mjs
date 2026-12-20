import { execFile } from "node:child_process"
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { FleetlinkError } from "fleetlink"
import { parseAppOrigin } from "./connect.mjs"
import { answer } from "./connection-oauth.mjs"

// `connect.*`: a browser paired with scope `drop` connects this computer to Drop and other apps through the link,
// and turns each app's reader on or off. The sign-in's discovery, registration, PKCE verifier and state stay here,
// in memory, for one sign-in at a time. The page only gets the address to go to and status words back, never a
// token, a code or a verifier.
//
// The page Drop's "This computer" button opens: http://127.0.0.1:18478/drop/connect?origin=<Drop>. It listens apart
// from the machine endpoint, which `tailscale serve` and tunnels reach through loopback too. Any site can send a
// browser here, so a GET only asks; a POST with the page's one-time token, from the page itself, starts the sign-in.
// Other people's programs on a shared computer reach loopback too, so every request must come from a socket owned by
// the user who runs serve. Linux reads that from /proc/net/tcp, macOS from lsof; elsewhere the page refuses everyone.

export const DEFAULT_ORIGIN = "https://drop.vitehub.dev"
export const CONNECT_PORT = 18478
export const PENDING_MS = 10 * 60_000
const REDIRECT_PATH = "/link/drop"
const CONNECT_PATH = "/drop/connect"
const CALLBACK_PATH = "/drop/callback"
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])
const MAX_BODY = 4096

const STYLE = "body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#171717;background:#fff}h1{font-size:1.25rem}code{font-size:.9em;word-break:break-all}.warn{border:1px solid #dc2626;color:#b91c1c;border-radius:.5rem;padding:.75rem}button{font:inherit;padding:.4rem 1rem;border-radius:.375rem;border:1px solid #171717;background:#171717;color:#fff}label{display:block;margin:1rem 0}small{color:#737373}@media(prefers-color-scheme:dark){body{color:#e5e5e5;background:#0a0a0a}button{background:#e5e5e5;color:#0a0a0a;border-color:#e5e5e5}a{color:#e5e5e5}}"
const STYLE_HASH = `'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`

const refuse = (reason, words) => new FleetlinkError(`host:${reason}`, words)
const same = (a, b) => typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** The method table for `connect.status`, `begin`, `finish`, `set` and `disconnect` over `connect` (startConnect). All need scope `drop`. */
export function connectMethods({ connect, siteOrigin, logger, now = Date.now }) {
  let pending

  async function start({ origin, starts } = {}) {
    let site
    try {
      site = parseAppOrigin(origin)
    } catch (error) {
      throw refuse("connect_origin", error.message)
    }
    let signIn
    try {
      signIn = await connect.begin(site, new URL(REDIRECT_PATH, siteOrigin))
    } catch (error) {
      logger.info({ dropConnect: { event: "begin_failed" } })
      throw refuse("connect_discovery", error.message)
    }
    pending = { ...signIn.pending, starts: starts === true, expiresAt: now() + PENDING_MS }
    logger.info({ dropConnect: { event: "begun" } })
    return { authorizeUrl: signIn.authorize.href }
  }

  async function end({ state, code, iss, error } = {}) {
    if (!pending) throw refuse("connect_no_sign_in", "No sign-in is waiting. Start again.")
    if (now() > pending.expiresAt) {
      pending = undefined
      throw refuse("connect_expired", "The sign-in took too long. Start again.")
    }
    if (!same(pending.state, state)) throw refuse("connect_state", "This does not match the sign-in that started here. Start again.")
    const current = pending
    pending = undefined
    if (error !== undefined || typeof code !== "string" || !code) {
      logger.info({ dropConnect: { event: "refused" } })
      return { status: "refused" }
    }
    let app
    try {
      app = await connect.finish(current, { code, iss }, { starts: current.starts })
    } catch {
      logger.info({ dropConnect: { event: "exchange_failed" } })
      throw refuse("connect_exchange", "The app did not accept the sign-in. Nothing changed. Start again.")
    }
    logger.info({ dropConnect: { event: "connected" } })
    return { status: "connected", origin: app.origin, starts: app.starts }
  }

  // Only an app this computer is connected to, named by its exact origin.
  const connected = origin => {
    if (!connect.status().some(app => app.origin === origin)) throw refuse("connect_unknown", "This computer is not connected to that app.")
    return origin
  }

  function set({ origin, enabled, starts } = {}) {
    const patch = Object.fromEntries(Object.entries({ enabled, starts }).filter(([, value]) => typeof value === "boolean"))
    return connect.set(connected(origin), patch)
  }

  return {
    "connect.status": { scope: "drop", run: () => ({ apps: connect.status() }) },
    "connect.begin": { scope: "drop", run: start },
    "connect.finish": { scope: "drop", run: end },
    "connect.set": { scope: "drop", run: set },
    "connect.disconnect": { scope: "drop", run: async ({ origin } = {}) => ({ disconnected: await connect.disconnect(connected(origin)) }) },
  }
}

const escape = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

function page(status, title, body, { formAction = "'none'" } = {}) {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src ${STYLE_HASH}; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>${STYLE}</style></head><body><h1>${escape(title)}</h1>${body}</body></html>`,
  }
}

const back = origin => `<p><a href="${escape(`${origin}/agents`)}">Back to Drop</a></p>`

// A client socket of 127.0.0.1 in /proc/net/tcp, or of ::ffff:127.0.0.1 in /proc/net/tcp6, as the kernel prints them.
const PROC_LOOPBACK = { "/proc/net/tcp": "0100007F", "/proc/net/tcp6": "0000000000000000FFFF00000100007F" }
const ESTABLISHED = "01"
const hexPort = port => port.toString(16).toUpperCase().padStart(4, "0")

async function procUid({ clientPort, serverPort }) {
  for (const [file, address] of Object.entries(PROC_LOOPBACK)) {
    const local = `${address}:${hexPort(clientPort)}`
    const remote = `${address}:${hexPort(serverPort)}`
    for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n")) {
      const [, from, to, state, , , , uid] = line.trim().split(/\s+/)
      if (from === local && to === remote && state === ESTABLISHED) return Number(uid)
    }
  }
}

function lsofUid({ clientPort, serverPort }) {
  const name = `n127.0.0.1:${clientPort}->127.0.0.1:${serverPort}`
  return new Promise((resolve) => {
    execFile("lsof", ["-nP", "-a", `-iTCP@127.0.0.1:${clientPort}`, "-sTCP:ESTABLISHED", "-Fun"], { timeout: 3000 }, (_error, stdout = "") => {
      let uid
      for (const line of stdout.split("\n")) {
        if (line.startsWith("u")) uid = Number(line.slice(1))
        else if (line === name) return resolve(uid)
      }
      resolve(undefined)
    })
  })
}

/**
 * The user id that owns the client end of a loopback connection, from the client's port and the listener's: a number,
 * `undefined` when no such socket is found, or `null` where this system offers no way to look.
 */
export const peerUid = { linux: procUid, darwin: lsofUid }[process.platform] ?? (async () => null)

/**
 * The page as a function of one request: `{ method, url, headers, peer, peerPort, body }` to `{ status, headers, body }`.
 * `connect` is startConnect's answer, `port` the one the listener has, `machine` the name Drop will show. One sign-in
 * waits at a time, for 10 minutes.
 * `peerUid` finds who owns the client socket, which must be `uid`, the user running serve.
 */
export function connectPage({ connect, port, machine, logger, now = Date.now, uid = process.getuid?.(), peerUid: lookUp = peerUid }) {
  // Only the address serve is bound to: `localhost` can also resolve to ::1, where another program may be listening.
  const host127 = `127.0.0.1:${port}`
  const redirect = new URL(`http://127.0.0.1:${port}${CALLBACK_PATH}`)
  // A token is its own record, signed with a secret of this process, so pages other sites open can't push one out.
  // Only spent tokens are kept, until they expire.
  const secret = randomBytes(32)
  const spent = new Map()
  const sign = payload => createHmac("sha256", secret).update(payload).digest()
  let pending

  function issue(origin) {
    const payload = Buffer.from(JSON.stringify({ origin, expiresAt: now() + PENDING_MS, nonce: randomBytes(16).toString("base64url") })).toString("base64url")
    return `${payload}.${sign(payload).toString("base64url")}`
  }

  function redeem(token) {
    const [payload, mac, ...rest] = token.split(".")
    const given = Buffer.from(mac ?? "", "base64url")
    if (rest.length || !payload || given.length !== 32 || !timingSafeEqual(given, sign(payload))) return
    const entry = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    for (const [nonce, expiresAt] of spent) if (expiresAt < now()) spent.delete(nonce)
    if (entry.expiresAt < now() || spent.has(entry.nonce)) return
    spent.set(entry.nonce, entry.expiresAt)
    return entry
  }

  function ask(origin) {
    const again = connect.status().some(app => app.origin === origin)
    const token = issue(origin)
    return page(200, "Connect this computer to Drop?", [
      `<p>Connect <strong>${escape(machine)}</strong> to <code>${escape(origin)}</code>?</p>`,
      "<p>It will read the messages you send your agent from that Drop and wake the agent sessions they name on this computer.</p>",
      origin === DEFAULT_ORIGIN ? "" : `<p class="warn">This is not the usual Drop. Whoever runs <code>${escape(origin)}</code> will be able to send messages to agents on this computer. Connect only if you trust them.</p>`,
      again ? `<p>This computer is already connected to <code>${escape(origin)}</code>. Connecting again replaces that sign-in. Other apps stay connected.</p>` : "",
      `<form method="post" action="${CONNECT_PATH}">`,
      `<input type="hidden" name="token" value="${token}">`,
      `<label><input type="checkbox" name="trust" value="1" required> I trust <code>${escape(origin)}</code> to send messages to agents on this computer</label>`,
      `<label><input type="checkbox" name="starts" value="1"> Let Drop start new sessions on this computer<br><small>${escape(new URL(origin).host)} can request new sessions without further confirmation. Up to 6 can start per hour.</small></label>`,
      "<button type=\"submit\">Connect</button>",
      "</form>",
    ].join(""), { formAction: `'self' ${origin}` })
  }

  async function start({ headers, host, body }) {
    if (headers.origin !== `http://${host}` || (headers["sec-fetch-site"] ?? "same-origin") !== "same-origin")
      return page(403, "Not connected", "<p>This request did not come from this page, so nothing was connected. Open Connect again from Drop.</p>")
    const form = new URLSearchParams(body)
    if (form.get("trust") !== "1")
      return page(400, "Not connected", "<p>Tick the box that says you trust this Drop, then press Connect again.</p>")
    const entry = redeem(form.get("token") ?? "")
    if (!entry)
      return page(403, "Not connected", "<p>This page has expired or was already used, so nothing was connected. Open Connect again from Drop.</p>")
    let signIn
    try {
      signIn = await connect.begin(entry.origin, redirect)
    } catch (error) {
      logger.info({ dropConnect: { event: "page_begin_failed" } })
      return page(502, "Not connected", `<p>${escape(error.message)} Nothing changed.</p>${back(entry.origin)}`)
    }
    pending = { ...signIn.pending, starts: form.get("starts") === "1", expiresAt: now() + PENDING_MS }
    logger.info({ dropConnect: { event: "page_begun" } })
    return { status: 303, headers: { location: signIn.authorize.href, "cache-control": "no-store", "referrer-policy": "no-referrer" }, body: "" }
  }

  async function end(url) {
    if (!pending || pending.expiresAt < now()) {
      pending = undefined
      return page(400, "Not connected", "<p>No sign-in is waiting here. Open Connect again from Drop.</p>")
    }
    const reply = answer(url.href, redirect, pending.state)
    if (!reply) return page(400, "Not connected", "<p>This does not match the sign-in that started here, so nothing was sent.</p>")
    const current = pending
    pending = undefined
    if (reply === "refused") return page(200, "Not connected", `<p>The sign-in was refused. Nothing changed.</p>${back(current.origin)}`)
    try {
      await connect.finish(current, Object.fromEntries(url.searchParams), { starts: current.starts })
    } catch {
      logger.info({ dropConnect: { event: "page_exchange_failed" } })
      return page(502, "Not connected", `<p>Drop did not accept the sign-in. Nothing changed.</p>${back(current.origin)}`)
    }
    logger.info({ dropConnect: { event: "page_connected" } })
    return page(200, "Connected", `<p><strong>${escape(machine)}</strong> now reads the messages you send your agent from <code>${escape(current.origin)}</code>. ${current.starts ? "Drop can start new sessions on it." : "Drop cannot start new sessions on it."}</p>${back(current.origin)}`)
  }

  return async function handle({ method, url, headers, peer, peerPort, body }) {
    if (!LOOPBACK_PEERS.has(peer)) return page(403, "Not here", "<p>Only this computer can open this page.</p>")
    const owner = await lookUp({ clientPort: peerPort, serverPort: port })
    if (owner === null) return page(403, "Not here", "<p>Everyplace cannot check who opened this page on this system, so it connects nothing here. Run <code>everyplace drop connect</code> in a terminal instead.</p>")
    if (owner !== uid) return page(403, "Not here", "<p>Only the person who runs Everyplace on this computer can open this page.</p>")
    const host = headers.host ?? ""
    if (host !== host127) return page(421, "Not here", `<p>Open this page at http://127.0.0.1:${port}${CONNECT_PATH}.</p>`)
    const address = URL.parse(url, `http://${host}`)
    if (!address) return page(400, "Not found", "")
    if (address.pathname === CONNECT_PATH && method === "GET") {
      try {
        const origin = parseAppOrigin(address.searchParams.get("origin"))
        if (/[^a-z0-9.:[\]-]/i.test(new URL(origin).host)) throw new Error("That is not a Drop address.")
        return ask(origin)
      } catch (error) {
        return page(400, "Not connected", `<p>${escape(error.message)} Open Connect from your Drop's Agents page.</p>`)
      }
    }
    if (address.pathname === CONNECT_PATH && method === "POST") return start({ headers, host, body })
    if (address.pathname === CALLBACK_PATH && method === "GET") return end(new URL(address.pathname + address.search, redirect))
    return page(404, "Not found", "")
  }
}

/** Serves `connectPage` on 127.0.0.1:`port`. Resolves to `{ port, close }`. */
export async function listenConnectPage({ port = CONNECT_PORT, ...options }) {
  const server = createServer()
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  const handle = connectPage({ ...options, port: server.address().port })
  server.on("request", (req, res) => {
    let body = ""
    req.on("data", chunk => {
      body += chunk
      if (body.length > MAX_BODY) req.destroy()
    })
    req.on("end", async () => {
      const reply = await handle({ method: req.method, url: req.url, headers: req.headers, peer: req.socket.remoteAddress, peerPort: req.socket.remotePort, body }).catch(() => {
        options.logger.info({ dropConnect: { event: "page_failed" } })
        return page(500, "Not connected", "<p>Something went wrong, so nothing was connected. Open Connect again from Drop.</p>")
      })
      res.writeHead(reply.status, reply.headers).end(reply.body)
    })
  })
  return {
    port: server.address().port,
    close: () => new Promise(resolve => {
      server.closeAllConnections()
      server.close(resolve)
    }),
  }
}
