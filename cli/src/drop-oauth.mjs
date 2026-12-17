// `everyplace drop connect`: sign in to Drop with OAuth (authorization code, PKCE, loopback redirect) for a
// token whose only resource is the owner feed. Codex's `mcp login` signs in to MCP servers and cannot ask for
// another resource, so this runs its own flow and reuses only the check of a pasted redirect address.
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { join } from "node:path"
import { answer } from "./connection-oauth.mjs"
import { readLine } from "./connection-setup.mjs"
import { writeFile } from "./files.mjs"

export const FEED_PATH = "/api/agent/feed"
const SCOPE = "openid offline_access"

/** The reader's files: `feed.json` (settings), `token.json` (0600), `status.json` and `starts.json` (recent and unacknowledged starts). */
export function dropFiles(where) {
  const dir = join(where.data, "drop")
  return { config: join(dir, "feed.json"), token: join(dir, "token.json"), status: join(dir, "status.json"), starts: join(dir, "starts.json") }
}

export const readJson = file => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
export const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + "\n")
export const readTokens = where => readJson(dropFiles(where).token)
export const saveTokens = (where, tokens) => writeJson(dropFiles(where).token, tokens)

export function pkce() {
  const verifier = randomBytes(32).toString("base64url")
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }
}

async function fetchJson(url, failure, init) {
  const res = await fetch(url, { ...init, headers: { accept: "application/json", ...init?.headers } })
  if (!res.ok) throw new Error(`${failure} (HTTP ${res.status}).`)
  return res.json()
}

/** The authorization server of `<origin>/api/agent/feed`, from its RFC 9728 resource metadata and RFC 8414 server metadata. */
async function discover(origin) {
  const resource = await fetchJson(`${origin}/.well-known/oauth-protected-resource${FEED_PATH}`, `${origin} does not offer an agent feed`)
  const issuer = new URL(resource.authorization_servers[0])
  const server = await fetchJson(new URL(`/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`, issuer), `${origin} does not describe its sign-in`)
  if (!server.registration_endpoint) throw new Error(`${origin} does not let Everyplace register for sign-in.`)
  return server
}

/** Posts a token request. `refused` tells a revoked sign-in from an outage. */
async function tokenRequest(endpoint, form) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body.access_token) {
    const refused = res.status < 500 && ![408, 425, 429].includes(res.status) && body?.error !== "temporarily_unavailable"
    throw Object.assign(new Error(`Drop did not issue a token (HTTP ${res.status}).`), { refused })
  }
  return body
}

const issued = (tokens, body, now) => ({
  ...tokens, accessToken: body.access_token, refreshToken: body.refresh_token ?? tokens.refreshToken, expiresAt: now + body.expires_in * 1000,
})

/** Swaps the refresh token for a new access token for the same resource and saves both. */
export async function refresh(where, tokens, now = Date.now()) {
  const body = await tokenRequest(tokens.tokenEndpoint, { grant_type: "refresh_token", refresh_token: tokens.refreshToken, client_id: tokens.clientId, resource: tokens.resource })
  const next = issued(tokens, body, now)
  saveTokens(where, next)
  return next
}

/** The redirect that comes back to the loopback listener, or undefined if nothing does. */
function callback(listener, redirect, state) {
  return new Promise(resolve => listener.on("request", (req, res) => {
    const url = new URL(req.url, redirect)
    const reply = answer(url.href, redirect, state)
    if (!reply) return res.writeHead(404).end()
    res.writeHead(200, { "content-type": "text/plain" }).end(reply === "code" ? "Signed in to Drop. You can close this page." : "Sign-in refused. You can close this page.")
    resolve(url.href)
  }))
}

/**
 * Signs in to the Drop at `origin` and saves the tokens. The person approves in a browser on this computer,
 * which returns to the loopback listener, or on another device and pastes the address it ended on.
 */
export async function connect({ origin, where, input, output }) {
  const server = await discover(origin)
  const resource = `${origin}${FEED_PATH}`
  const listener = createServer().listen(0, "127.0.0.1")
  await once(listener, "listening")
  try {
    const redirect = new URL(`http://127.0.0.1:${listener.address().port}/callback`)
    const { client_id: clientId } = await fetchJson(server.registration_endpoint, "Drop did not register Everyplace for sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Everyplace", redirect_uris: [redirect.href], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    })
    const { verifier, challenge } = pkce()
    const state = randomBytes(16).toString("base64url")
    const authorize = new URL(server.authorization_endpoint)
    const query = { response_type: "code", client_id: clientId, redirect_uri: redirect.href, scope: SCOPE, state, code_challenge: challenge, code_challenge_method: "S256", resource }
    for (const [name, value] of Object.entries(query)) authorize.searchParams.set(name, value)

    output.write(`Open this address in a browser and sign in to Drop:\n${authorize}\n\n`)
    const waiting = new AbortController()
    const back = await Promise.race([
      callback(listener, redirect, state),
      readLine(input, output, "On another device? Paste the address the browser ended on, even if the page did not load (input hidden): ", true, waiting.signal).catch(() => undefined),
    ])
    waiting.abort()
    if (!back) throw new Error("Sign-in cancelled. Nothing was saved.")
    const reply = answer(back, redirect, state)
    if (reply === "refused") throw new Error("The sign-in was refused, so nothing was saved.")
    if (reply !== "code") throw new Error("That address does not match this sign-in, so nothing was sent. Run everyplace drop connect again.")

    const started = Date.now()
    const body = await tokenRequest(server.token_endpoint, {
      grant_type: "authorization_code", code: new URL(back).searchParams.get("code"), code_verifier: verifier, redirect_uri: redirect.href, client_id: clientId, resource,
    })
    saveTokens(where, issued({ origin, resource, clientId, tokenEndpoint: server.token_endpoint }, body, started))
    rmSync(dropFiles(where).status, { force: true })
  } finally {
    listener.closeAllConnections()
    listener.close()
  }
}
