import { readFileSync } from "node:fs"
import http from "node:http"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

function supportsPoolStatus(version) {
  const match = /^v?8\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[\w.-]+)?$/.exec(version ?? "")
  return match && (Number(match[1]) > 1 || (match[1] === "1" && Number(match[2]) >= 23))
}

const panel = "http://127.0.0.1:8317/management.html#/oauth"
const localAgent = () => new http.Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 1000, scheduling: "lifo" })

export function localProxy(keyFile, service = "Teleproxy") {
  if (!keyFile) throw new Error("Set EVERYPLACE_TELEPROXY_KEY_FILE on the primary server.")
  const key = readFileSync(keyFile, "utf8").trim()
  if (!key) throw new Error(`The ${service} management key file is empty.`)
  const agent = localAgent()

  return async function request(path, payload) {
    const response = await new Promise((resolve, reject) => {
      const options = {
        hostname: "127.0.0.1",
        port: 8317,
        path: `/v0/management/${path}`,
        agent,
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      }
      if (!payload) return http.get(options, resolve).once("error", reject)
      http.request({ ...options, method: "POST", headers: { ...options.headers, "content-type": "application/json" } }, resolve)
        .once("error", reject).end(JSON.stringify(payload))
    })
    try {
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw Object.assign(new Error(`${service} request failed (HTTP ${response.statusCode}). Check the local service and management key.`), { status: response.statusCode })
      if (!supportsPoolStatus(response.headers["x-cpa-version"]))
        throw new Error(`${service} requires a stable CLIProxyAPI 8.x release (8.1.23 or later). Use the local OAuth panel at ${panel} instead.`)
      let body = ""
      for await (const chunk of response.setEncoding("utf8")) body += chunk
      try {
        return JSON.parse(body)
      } catch {
        throw new Error(`Invalid response from the local ${service} service.`)
      }
    } finally {
      if (!response.readableEnded) response.destroy()
    }
  }
}

export async function login(provider, keyFile, output, command) {
  const service = command === "pool" ? "Pool" : "Teleproxy"
  if (provider !== "claude" && provider !== "codex") throw new Error(`Run everyplace ${command} login <claude|codex>.`)
  if (!output.isTTY) throw new Error(`Run ${service} sign-in in a private terminal on this computer.`)
  if (!keyFile) {
    output.write(`Open ${panel} on this server. Sign in to the local panel and choose ${provider === "claude" ? "Claude Code" : "Codex"} under OAuth.\n`)
    return 0
  }
  const request = localProxy(keyFile, service)
  const claude = provider === "claude"
  const { url, state } = await request(`${claude ? "anthropic" : "codex"}-auth-url?is_webui=true`)
  const origin = claude ? "https://claude.ai" : "https://auth.openai.com"
  const link = URL.parse(url)
  if (!state || link?.origin !== origin || link.pathname !== "/oauth/authorize" || link.username || link.password || link.searchParams.get("state") !== state)
    throw new Error(`${service} returned an invalid sign-in link.`)
  output.write(`Open this link on this computer and choose the account to add:\n${link.href}\n`)

  const deadline = Date.now() + 300_000
  while (Date.now() < deadline) {
    const result = await request(`get-auth-status?state=${encodeURIComponent(state)}`)
    if (result.status === "ok" && result.saved !== false && !result.requires_sign_in) {
      output.write(`Signed in to ${claude ? "Claude Code" : "Codex"}.\n`)
      return 0
    }
    if (result.status !== "wait") throw new Error(`Sign-in failed. Start a new ${service} login.`)
    await sleep(2000)
  }
  throw new Error(`Sign-in timed out. Start a new ${service} login.`)
}

// Keep the existing quota reporter and reset confirmation flow. Only fixed
// operation names and opaque account handles cross the native control socket.
export function nativePool(directory) {
  const agent = localAgent()
  return async (action, input = {}) => {
    const body = { auth_index: input.auth_index }
    if (action === "api-call") {
      const match = new URL(input.url).pathname.match(/\/(usage|profile|rate-limit-reset-credits(?:\/consume)?)$/)
      if (!match) throw new Error("Unsupported quota operation")
      body.operation = match[1]
      if (input.data) body.requestId = JSON.parse(input.data).redeem_request_id
    } else if (action !== "auth-files" && action !== "reset-quota") throw new Error("Unsupported pool operation")
    const response = await new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: join(directory, "control.sock"), method: "POST", path: "/" + action,
        agent, signal: AbortSignal.timeout(25_000),
      }, resolve)
      req.once("error", reject)
      req.end(JSON.stringify(body))
    })
    let text = ""
    for await (const chunk of response.setEncoding("utf8")) text += chunk
    if (response.statusCode !== 200) throw new Error("Native Teleproxy request refused")
    return JSON.parse(text)
  }
}
