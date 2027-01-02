// `everyplace connections login`: Codex's headless sign-in, with the address checked before Codex gets it.
// Codex 0.177.4 with --no-browser takes the callback address on stdin as well as on its loopback listener;
// this hands it over stdin, so a pasted address never reaches the network.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { utimesSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { needsClient, presetScopes } from "./connection-presets.mjs"
import { readLine, saveOauth } from "./connection-setup.mjs"

// A whole line only: output arrives in chunks, and an address cut at a chunk boundary must not match.
export const URL_LINE = /^(https?:\/\/\S+)\r?\n/m
// Codex prints it in seconds. A cold start on a busy disk, or a slow service that it asks first, takes longer.
const ADDRESS_MS = 90_000
const ANSWER_MS = 10_000
const OFFLINE = [["access_type", "offline"], ["prompt", "consent"]]

/**
 * Appends the fixed parameters Google needs to issue a refresh token to the printed text, so the rest of the
 * address stays byte for byte as Codex printed it. A parameter Codex already set is left as it is.
 */
export function offline(printed) {
  const url = new URL(printed)
  if (url.hostname !== "accounts.google.com") return printed
  const missing = OFFLINE.filter(([name]) => !url.searchParams.has(name))
  if (!missing.length) return printed
  const hash = printed.indexOf("#")
  const [head, tail] = hash === -1 ? [printed, ""] : [printed.slice(0, hash), printed.slice(hash)]
  const joiner = !head.includes("?") ? "?" : /[?&]$/.test(head) ? "" : "&"
  return head + joiner + missing.map(pair => pair.join("=")).join("&") + tail
}

/** This sign-in's own redirect, with its state: a code means consent, an error means it was refused. */
export function answer(pasted, redirect, state) {
  const url = URL.parse(pasted)
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port !== redirect.port
    || url.pathname !== redirect.pathname || url.username || url.password || url.searchParams.get("state") !== state) return
  return url.searchParams.get("code") ? "code" : url.searchParams.has("error") ? "refused" : undefined
}

/** One request to the service, with its JSON when it succeeds. The limit covers the body too. */
async function ask(url, init) {
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(ANSWER_MS), ...init })
    return { ok: res.ok, status: res.status, data: res.ok ? await res.json() : undefined }
  } catch (error) {
    if (error.name !== "TimeoutError") throw error
    throw new Error(`${new URL(url).host} did not answer in ${ANSWER_MS / 1000} seconds, so the sign-in stopped. Check that the service is up, then run the command again.`)
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = probe.address()
    probe.close(() => resolve(port))
  })
})

/**
 * The path segment Codex 0.179 adds to its callback for one server: nine bytes of the SHA-256 of the server address.
 * Codex leaves it out when the authorization server names itself in its answer, so both addresses are registered.
 */
export function callbackId(serverUrl) {
  const url = new URL(serverUrl)
  url.hash = ""
  return createHash("sha256").update(url.href).digest().subarray(0, 9).toString("base64url")
}

/**
 * Registers Everyplace as the server's OAuth client and saves it in config.toml, so the server lists the sign-in
 * as "Everyplace". Without it Codex registers itself as "Codex". Servers with no registration endpoint are left alone.
 * Returns the registered callback address, or undefined when nothing was registered.
 */
async function registerClient(key, serverUrl, home) {
  if (needsClient(serverUrl)) return
  const { origin, pathname } = new URL(serverUrl)
  const metadata = origin + "/.well-known/oauth-protected-resource"
  let resource = await ask(metadata + (pathname === "/" ? "" : pathname))
  if (resource.status === 404 && pathname !== "/") resource = await ask(metadata)
  if (!resource.ok) return
  const issuer = new URL(resource.data.authorization_servers?.[0] ?? origin)
  const server = await ask(new URL(`/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`, issuer))
  const registration = server.data?.registration_endpoint
  if (!registration) return
  const callback = `http://127.0.0.1:${await freePort()}/callback`
  const client = await ask(registration, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Everyplace",
      redirect_uris: [callback, `${callback}/${callbackId(serverUrl)}`],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  })
  if (!client.ok) throw new Error(`${origin} refused to register Everyplace for ${key} (HTTP ${client.status}).`)
  saveOauth(home, key, serverUrl, { client_id: client.data.client_id, callback_url: callback })
  return callback
}

export async function signIn(key, { url: serverUrl, oauth }, { access, writes = [], scopes }, { home, env, input, output }) {
  if (scopes !== undefined && (access !== undefined || writes.length)) throw new Error("Use --scopes alone, or --access and --write.")
  const chosen = scopes !== undefined ? scopes.split(",").filter(Boolean) : presetScopes(serverUrl, access, writes)
  if (scopes !== undefined && !chosen.length) throw new Error("--scopes needs at least one scope.")
  if (!chosen && (access !== undefined || writes.length)) throw new Error("This service has no scope preset. Name its scopes with --scopes <a,b>.")

  const callback = URL.parse((oauth?.client_id ? oauth.callback_url : await registerClient(key, serverUrl, home)) ?? "")
  // Codex listens on a new port for each sign-in, and a server may accept only the port its client registered.
  const port = callback?.hostname === "127.0.0.1" && callback.port ? ["-c", `mcp_oauth_callback_port=${callback.port}`] : []
  const codex = spawn("codex", ["mcp", "login", key, "--no-browser", ...port, ...chosen?.length ? ["--scopes", chosen.join(",")] : []], { env, stdio: "pipe" })
  codex.stdin.on("error", () => {})
  const exited = new Promise((resolve, reject) => {
    codex.once("error", () => reject(new Error("Cannot run codex. Install Codex and try again.")))
    codex.once("close", resolve)
  })
  const stop = async (message, expired = false) => {
    if (expired) {
      // The address deadline also bounds shutdown, even with inherited pipes.
      codex.kill("SIGKILL")
      codex.stdout.destroy()
      codex.stderr.destroy()
    } else codex.kill()
    await exited.catch(() => {})
    throw new Error(message)
  }
  let seen = "", late
  const printed = await new Promise((resolve, reject) => {
    const collect = chunk => {
      seen += chunk
      const match = URL_LINE.exec(seen)
      if (match) resolve(match[1])
    }
    codex.stdout.setEncoding("utf8").on("data", collect)
    codex.stderr.setEncoding("utf8").on("data", collect)
    exited.then(() => resolve(undefined), reject)
    late = setTimeout(resolve, ADDRESS_MS, "late")
  }).finally(() => clearTimeout(late))
  if (printed === "late") return stop(`Codex did not print a sign-in address for ${key} in ${ADDRESS_MS / 1000} seconds, so the sign-in stopped. Check that ${new URL(serverUrl).host} answers, then run the command again.`, true)
  if (!printed) throw new Error(`Codex did not start the sign-in for ${key}. Check it with codex mcp list.`)
  const authorize = new URL(printed)
  const redirect = URL.parse(authorize.searchParams.get("redirect_uri") ?? "")
  const state = authorize.searchParams.get("state")
  if (redirect?.protocol !== "http:" || redirect.hostname !== "127.0.0.1" || !state)
    return stop("Codex printed a sign-in address Everyplace cannot check, so the sign-in stopped.")

  output.write(`Open this address in a browser on any computer and sign in:\n${offline(printed)}\n\n`)
  const waiting = new AbortController()
  const pasted = await Promise.race([
    readLine(input, output, "Then paste the address the browser ended on, even if the page did not load (input hidden): ", true, waiting.signal).catch(() => undefined),
    exited.then(() => undefined, () => undefined),
  ])
  waiting.abort()
  if (codex.exitCode !== null || codex.signalCode !== null) throw new Error("Codex stopped waiting for the sign-in. Run the command again.")
  if (!pasted) return stop("Sign-in cancelled. Nothing was sent.")
  const reply = answer(pasted, redirect, state)
  if (reply === "refused") return stop("The sign-in was refused, so nothing was saved. Run the command again to retry.")
  if (reply !== "code")
    return stop("That address does not match this sign-in, so nothing was sent. Run the command again and paste the address from the same sign-in.")
  codex.stdin.end(pasted + "\n")
  if (await exited !== 0) throw new Error(`Codex could not finish the sign-in for ${key}. Run the command again.`)
  // Another account on the same client looks like a renewed token, so a new config.toml time tells running gateways.
  const now = new Date()
  utimesSync(join(home, "config.toml"), now, now)
}
