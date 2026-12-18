import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { answer } from "./connection-oauth.mjs"
import { DEFAULT_ORIGIN } from "./drop-feed.mjs"
import { begin, finish, parseDropOrigin, readTokens, turnOn } from "./drop-oauth.mjs"
import { PENDING_MS } from "./link-drop.mjs"

// The page Drop's "This computer" button opens: http://127.0.0.1:18478/drop/connect?origin=<Drop>. It listens apart
// from the machine endpoint, which `tailscale serve` and tunnels reach through loopback too. Any site can send a
// browser here, so a GET only asks; a POST with the page's one-time token, from the page itself, starts the sign-in.

export const CONNECT_PORT = 18478
const CONNECT_PATH = "/drop/connect"
const CALLBACK_PATH = "/drop/callback"
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"])
const MAX_BODY = 4096
const MAX_TOKENS = 32

const STYLE = "body{font:15px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#171717;background:#fff}h1{font-size:1.25rem}code{font-size:.9em;word-break:break-all}.warn{border:1px solid #dc2626;color:#b91c1c;border-radius:.5rem;padding:.75rem}button{font:inherit;padding:.4rem 1rem;border-radius:.375rem;border:1px solid #171717;background:#171717;color:#fff}label{display:block;margin:1rem 0}small{color:#737373}@media(prefers-color-scheme:dark){body{color:#e5e5e5;background:#0a0a0a}button{background:#e5e5e5;color:#0a0a0a;border-color:#e5e5e5}a{color:#e5e5e5}}"
const STYLE_HASH = `'sha256-${createHash("sha256").update(STYLE).digest("base64")}'`

const escape = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

function page(status, title, body, { formAction = "'none'" } = {}) {
  return {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; style-src ${STYLE_HASH}; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>${STYLE}</style></head><body><h1>${escape(title)}</h1>${body}</body></html>`,
  }
}

const back = origin => `<p><a href="${escape(`${origin}/agents`)}">Back to Drop</a></p>`

/**
 * The page as a function of one request: `{ method, url, headers, peer, body }` to `{ status, headers, body }`.
 * `port` is the one the listener has, `machine` the name Drop will show. One sign-in waits at a time, for 10 minutes.
 */
export function connectPage({ where, port, machine, logger, now = Date.now }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
  const redirect = new URL(`http://127.0.0.1:${port}${CALLBACK_PATH}`)
  const tokens = new Map()
  let pending

  function issue(origin) {
    for (const [token, entry] of tokens) if (entry.expiresAt < now() || tokens.size >= MAX_TOKENS) tokens.delete(token)
    const token = randomBytes(32).toString("base64url")
    tokens.set(token, { origin, expiresAt: now() + PENDING_MS })
    return token
  }

  function ask(origin) {
    const current = readTokens(where)?.origin
    const replacing = current && current !== origin
    const token = issue(origin)
    return page(200, "Connect this computer to Drop?", [
      `<p>Connect <strong>${escape(machine)}</strong> to <code>${escape(origin)}</code>?</p>`,
      "<p>It will read the messages you send your agent from that Drop and wake the agent sessions they name on this computer.</p>",
      origin === DEFAULT_ORIGIN ? "" : `<p class="warn">This is not the usual Drop. Whoever runs <code>${escape(origin)}</code> will be able to send messages to agents on this computer. Connect only if you trust them.</p>`,
      replacing ? `<p class="warn">This computer is connected to <code>${escape(current)}</code>. Connecting replaces it.</p>` : "",
      `<form method="post" action="${CONNECT_PATH}">`,
      `<input type="hidden" name="token" value="${token}">`,
      replacing ? `<input type="hidden" name="replace" value="${escape(current)}">` : "",
      `<label><input type="checkbox" name="starts" value="1"> Let Drop start new sessions on this computer<br><small>${escape(new URL(origin).host)} can request new sessions without further confirmation. Up to 6 can start per hour.</small></label>`,
      `<button type="submit">${replacing ? "Replace and connect" : "Connect"}</button>`,
      "</form>",
    ].join(""), { formAction: `'self' ${origin}` })
  }

  async function start({ headers, host, body }) {
    if (headers.origin !== `http://${host}` || (headers["sec-fetch-site"] ?? "same-origin") !== "same-origin")
      return page(403, "Not connected", "<p>This request did not come from this page, so nothing was connected. Open Connect again from Drop.</p>")
    const form = new URLSearchParams(body)
    const entry = tokens.get(form.get("token") ?? "")
    tokens.delete(form.get("token") ?? "")
    if (!entry || entry.expiresAt < now())
      return page(403, "Not connected", "<p>This page has expired or was already used, so nothing was connected. Open Connect again from Drop.</p>")
    const current = readTokens(where)?.origin
    if (current && current !== entry.origin && form.get("replace") !== current)
      return page(409, "Not connected", `<p>This computer is connected to <code>${escape(current)}</code>. Open Connect again from Drop and confirm replacing it.</p>`)
    let signIn
    try {
      signIn = await begin(entry.origin, redirect)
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
      await finish(where, current, Object.fromEntries(url.searchParams))
    } catch {
      logger.info({ dropConnect: { event: "page_exchange_failed" } })
      return page(502, "Not connected", `<p>Drop did not accept the sign-in. Nothing changed.</p>${back(current.origin)}`)
    }
    turnOn(where, current.origin, current.starts)
    logger.info({ dropConnect: { event: "page_connected" } })
    return page(200, "Connected", `<p><strong>${escape(machine)}</strong> now reads the messages you send your agent from <code>${escape(current.origin)}</code>. ${current.starts ? "Drop can start new sessions on it." : "Drop cannot start new sessions on it."}</p>${back(current.origin)}`)
  }

  return async function handle({ method, url, headers, peer, body }) {
    if (!LOOPBACK_PEERS.has(peer)) return page(403, "Not here", "<p>Only this computer can open this page.</p>")
    const host = headers.host ?? ""
    if (!hosts.has(host)) return page(421, "Not here", `<p>Open this page at http://127.0.0.1:${port}${CONNECT_PATH}.</p>`)
    const address = new URL(url, `http://${host}`)
    if (address.pathname === CONNECT_PATH && method === "GET") {
      try {
        return ask(parseDropOrigin(address.searchParams.get("origin")))
      } catch (error) {
        return page(400, "Not connected", `<p>${escape(error.message)} Open Connect from your Drop's Agents page.</p>`)
      }
    }
    if (address.pathname === CONNECT_PATH && method === "POST") return start({ headers, host, body })
    if (address.pathname === CALLBACK_PATH && method === "GET") return end(new URL(url, redirect))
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
      const reply = await handle({ method: req.method, url: req.url, headers: req.headers, peer: req.socket.remoteAddress, body })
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
