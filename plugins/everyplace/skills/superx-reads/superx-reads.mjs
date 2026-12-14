#!/usr/bin/env node
import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { isAbsolute } from "node:path"

export const SUPERX_MCP = "https://api.superx.so/v1/mcp"
const PROTOCOL = "2025-06-18"
const LOOKUP_INPUT = ["include_quotes", "post_id"]
const ERROR_CODES = /\b(unauthorized|invalid_api_key|subscription_required|insufficient_scope|lookup_quota_exceeded|rate_limited|post_not_found|invalid_parameter)\b/
const KEYS = /sxk_[\w-]+/g

class Denied extends Error {
  constructor(message, code = "") {
    super(message)
    this.code = code
  }
}

/** Accepts a numeric post id or an https x.com / twitter.com status URL. */
export function postId(input) {
  if (typeof input !== "string") return ""
  const value = input.trim()
  if (/^\d{1,25}$/.test(value)) return value
  if (!URL.canParse(value)) return ""
  const url = new URL(value)
  const host = url.hostname.replace(/^(www|mobile)\./, "")
  const match = url.pathname.match(/^\/(?:\w{1,15}|i\/web)\/status\/(\d{1,25})\/?$/)
  return url.protocol === "https:" && (host === "x.com" || host === "twitter.com") && match ? match[1] : ""
}

function isSuperx(address) {
  return URL.canParse(address) && new URL(address).hostname.replace(/\.$/, "").toLowerCase() === "api.superx.so"
}

/** Picks the one direct SuperX registration that sends the key from an environment variable. Never returns header values. */
export function checkRegistration(registrations, name) {
  if (!Array.isArray(registrations)) throw new Denied("Could not read the profile's MCP registrations.")
  const superx = registrations.filter(entry => isSuperx(entry?.transport?.url))
  const keyed = superx.filter(({ transport }) => transport.url !== SUPERX_MCP || transport.http_headers || transport.http_headers_helper)
  if (keyed.length) {
    throw new Denied(`SuperX registration ${keyed.map(entry => `\`${entry.name}\``).join(", ")} keeps the key in the profile's config (a keyed URL or an inline header). Remove it, rotate the key, and register ${SUPERX_MCP} with bearer_token_env_var.`)
  }
  const chosen = superx.filter(entry => entry.name === name)
  if (chosen.length !== 1) throw new Denied(`The profile has no SuperX registration named \`${name}\` with the exact URL ${SUPERX_MCP}.`)
  const [{ enabled, transport }] = chosen
  if (enabled !== true || transport.type !== "streamable_http") throw new Denied(`\`${name}\` is not an enabled streamable HTTP registration.`)
  const envVar = transport.bearer_token_env_var
  if (typeof envVar !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(envVar)) throw new Denied(`\`${name}\` must send the key with bearer_token_env_var.`)
  return envVar
}

function httpReason(status, code, envVar) {
  if (status === 401) return `SuperX rejected the key for direct MCP access (401 ${code || "unauthorized"}). Being signed in on superx.so does not grant MCP access. Create or rotate an API key in the app's API / MCP / CLI tab, set it locally in ${envVar}, and run the check again. Don't switch to a keyed URL.`
  if (status === 403) return code === "subscription_required" ? "The key owner's SuperX subscription is not active (403 subscription_required)." : `SuperX refused the request (403 ${code || "forbidden"}).`
  if (status === 429) return `SuperX's ${code === "lookup_quota_exceeded" ? "daily live lookup allowance" : "rate limit"} is used up (429). Wait for the reset; don't retry in a loop.`
  return `SuperX MCP answered HTTP ${status}${code ? ` ${code}` : ""}.`
}

function toolReason(code, envVar) {
  if (code === "post_not_found") return "No public post with that id: it is deleted, protected or the id is wrong (checked twice)."
  if (code === "invalid_api_key" || code === "unauthorized") return httpReason(401, code, envVar)
  if (code === "subscription_required") return httpReason(403, code)
  if (code === "lookup_quota_exceeded" || code === "rate_limited") return httpReason(429, code)
  return `SuperX returned a tool error${code ? ` (${code})` : ""}.`
}

async function errorCode(response) {
  const body = await response.json().catch(() => null)
  const code = typeof body?.error === "string" ? body.error.split(":")[0] : body?.error?.code
  return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : ""
}

function parseReply(text, id) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return undefined }
  return [parsed].flat().find(item => item?.id === id && (Object.hasOwn(item, "result") || Object.hasOwn(item, "error")))
}

async function readMessage(response, id) {
  const isSse = (response.headers.get("content-type") ?? "").includes("text/event-stream")
  if (!isSse) {
    const reply = parseReply(await response.text(), id)
    if (reply) return reply
  } else if (response.body) {
    let partial = ""
    let afterCR = false
    let data = []
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const text = afterCR && chunk.startsWith("\n") ? chunk.slice(1) : chunk
      if (!text) continue
      afterCR = text.endsWith("\r")
      const lines = (partial + text).split(/\r\n?|\n/)
      partial = lines.pop()
      for (const line of lines) {
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
        else if (line === "" && data.length) {
          const reply = parseReply(data.join("\n"), id)
          if (reply) return reply
          data = []
        }
      }
    }
  }
  throw new Denied("SuperX MCP sent no recognizable JSON-RPC reply.")
}

/** A minimal streamable HTTP MCP client, pinned to SUPERX_MCP. Redirects fail so the key never leaves that URL. */
function connect(fetchImpl, key, envVar) {
  let session = null
  let version = null
  let next = 0
  return async function send(method, params) {
    const notify = method.startsWith("notifications/")
    const id = notify ? undefined : ++next
    const headers = { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" }
    if (version) headers["mcp-protocol-version"] = version
    if (session) headers["mcp-session-id"] = session
    const response = await fetchImpl(SUPERX_MCP, {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })
    session = response.headers.get("mcp-session-id") ?? session
    if (!response.ok) throw new Denied(httpReason(response.status, await errorCode(response), envVar))
    if (notify) return undefined
    const message = await readMessage(response, id)
    if (message.error) throw new Denied(`SuperX MCP refused ${method} (JSON-RPC ${Number(message.error.code)}).`)
    if (method === "initialize") version = typeof message.result?.protocolVersion === "string" ? message.result.protocolVersion : PROTOCOL
    return message.result
  }
}

/** Fails closed unless the server lists get_me and a lookup_x_post that takes only post_id and include_quotes. */
export function checkContract(tools) {
  const byName = new Map(tools.map(tool => [tool?.name, tool]))
  const lookup = byName.get("lookup_x_post")
  const schema = lookup?.inputSchema
  const properties = Object.keys(schema?.properties ?? {}).sort()
  if (!byName.has("get_me") || !lookup) throw new Denied("The server does not list get_me and lookup_x_post. It may not be SuperX's MCP server.")
  const required = schema?.required
  if (properties.join() !== LOOKUP_INPUT.join() || schema.properties.post_id?.type !== "string" || !Array.isArray(required) || required.length !== 1 || required[0] !== "post_id" || lookup.annotations?.destructiveHint === true) {
    throw new Denied("lookup_x_post no longer matches the documented input (post_id, include_quotes). Stop and update this skill.")
  }
}

async function listTools(send) {
  const tools = []
  let cursor
  for (let page = 0; page < 5; page++) {
    const result = await send("tools/list", cursor ? { cursor } : {})
    if (!Array.isArray(result?.tools)) throw new Denied("SuperX MCP sent no tool list.")
    tools.push(...result.tools)
    cursor = result.nextCursor
    if (!cursor) return tools
  }
  throw new Denied("SuperX MCP's tool list did not end within 5 pages.")
}

function payload(result, envVar) {
  if (result?.isError) {
    const code = JSON.stringify(result.content ?? "").match(ERROR_CODES)?.[1]
    throw new Denied(toolReason(code, envVar), code)
  }
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent
  const text = Array.isArray(result?.content) ? result.content.find(item => item?.type === "text")?.text : undefined
  try { return JSON.parse(text) } catch { return null }
}

/** Keeps the key's scopes and plan. Drops the owner's name and email, the key prefix and credits. */
export function keySummary(value) {
  const me = value?.data ?? value
  const scopes = me?.key?.scopes
  if (!Array.isArray(scopes) || !scopes.every(scope => typeof scope === "string")) throw new Denied("get_me did not return the key's scopes.")
  return { plan: typeof me.plan?.label === "string" ? me.plan.label : null, scopes, readOnly: !scopes.includes("write") }
}

const count = value => (Number.isInteger(value) && value >= 0 ? value : null)
const text = value => (typeof value === "string" ? value : null)

/** Returns the requested public post with a fixed set of fields, or refuses if it is another post. */
export function publicPost(value, id) {
  const data = value?.data ?? value
  const post = data?.post ?? data
  const url = text(post?.url)
  const statusUrl = new RegExp(`^https://(x|twitter)\\.com/\\w{1,15}/status/${id}$`)
  if (post?.id !== id || typeof post.text !== "string" || !url || !statusUrl.test(url)) {
    throw new Denied("SuperX did not return the requested post. Nothing was kept.")
  }
  const quoted = post.quoted_post && typeof post.quoted_post === "object" ? post.quoted_post : null
  const metrics = post.metrics ?? {}
  return {
    id, url, text: post.text, created_at: text(post.created_at), in_reply_to_id: text(post.in_reply_to_id),
    author: { username: text(post.author?.username), name: text(post.author?.name) },
    metrics: Object.fromEntries(["likes", "replies", "reposts", "quotes", "views", "bookmarks"].map(key => [key, count(metrics[key])])),
    media: Array.isArray(post.media) ? post.media.map(item => ({ type: text(item?.type), url: text(item?.url) })) : [],
    card: post.card ? { title: text(post.card.title), domain: text(post.card.domain), url: text(post.card.url) } : null,
    quoted_post: quoted ? { id: text(quoted.id), url: text(quoted.url), text: text(quoted.text), author: text(quoted.author?.username) } : null,
  }
}

function codexList(env) {
  return new Promise((resolve, reject) => {
    execFile("codex", ["mcp", "list", "--json"], { env, timeout: 20_000, maxBuffer: 4 << 20 }, (error, stdout) => {
      if (error) return reject(new Denied("`codex mcp list --json` failed for the selected profile."))
      try { resolve(JSON.parse(stdout)) } catch { reject(new Denied("`codex mcp list --json` printed no JSON.")) }
    })
  })
}

const USAGE = "Usage: CODEX_HOME=<profile> node superx-reads.mjs check|lookup <post-id-or-url> [--server <name>]"

/** `check` proves the profile's key reaches SuperX directly. `lookup` reads one public post. Prints one JSON line. */
export async function run(args, { env = process.env, list = codexList, fetch: fetchImpl = fetch, log = console.log } = {}) {
  const [command, ...rest] = args
  const at = rest.indexOf("--server")
  const server = at === -1 ? "superx_local" : rest[at + 1]
  const positional = at === -1 ? rest : rest.toSpliced(at, 2)
  let key = ""
  const print = (value) => {
    let line = JSON.stringify(value)
    if (key) line = line.replaceAll(key, "[redacted]")
    log(line.replace(KEYS, "[redacted]"))
  }
  if (!(command === "check" && positional.length === 0) && !(command === "lookup" && positional.length === 1) || !server) {
    print({ ok: false, reason: USAGE })
    return 2
  }
  try {
    const id = command === "lookup" ? postId(positional[0]) : ""
    if (command === "lookup" && !id) throw new Denied("Give one numeric post id or an https://x.com/<user>/status/<id> URL.")
    if (typeof env.CODEX_HOME !== "string" || !isAbsolute(env.CODEX_HOME)) throw new Denied("Set CODEX_HOME to the selected profile's absolute path.")
    const envVar = checkRegistration(await list(env), server)
    key = env[envVar] ?? ""
    if (!/^sxk_\S+$/.test(key)) throw new Denied(`${envVar} does not hold a SuperX API key in this environment.`)
    const send = connect(fetchImpl, key, envVar)
    await send("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "everyplace-superx-reads", version: "1" } })
    await send("notifications/initialized")
    checkContract(await listTools(send))
    if (command === "check") {
      print({ ok: true, server, endpoint: SUPERX_MCP, key: keySummary(payload(await send("tools/call", { name: "get_me", arguments: {} }), envVar)) })
      return 0
    }
    for (let attempt = 1; ; attempt++) {
      try {
        print({ ok: true, server, post: publicPost(payload(await send("tools/call", { name: "lookup_x_post", arguments: { post_id: id } }), envVar), id) })
        return 0
      } catch (error) {
        if (attempt > 1 || error.code !== "post_not_found") throw error
      }
    }
  } catch (error) {
    print({ ok: false, reason: error instanceof Denied ? error.message : `Could not reach SuperX MCP (${error?.name ?? "Error"}).` })
    return 1
  }
}

function isEntryPoint() {
  if (import.meta.main !== undefined) return import.meta.main
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename
  } catch {
    return false
  }
}

if (isEntryPoint()) process.exitCode = await run(process.argv.slice(2))
