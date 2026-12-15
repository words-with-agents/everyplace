import { createPublicKey, type KeyObject } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { Pool } from "./pool.ts"

export type Route = "native" | "messages-via-responses" | "responses-via-messages"

interface Listener {
  host: "127.0.0.1" | "::1"
  port: number
  clientToken: string
  clientTokenHashes?: string[]
  actions?: { key: KeyObject, machineId: string }
  maxTokens: number
  timeoutMs: number
}

type LocalUpstream = { port: number, key: string }

export type TeleproxyConfig = Listener & (
  | { pool: Pool, route: "native", upstream?: never }
  | { pool?: never, route: Route, upstream: URL, upstreamKey: string, codexFallback?: LocalUpstream, messages?: LocalUpstream, upstreamAuth: "bearer" | "x-api-key" }
)

const routes: Route[] = ["native", "messages-via-responses", "responses-via-messages"]
const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"])

/** Reads the pilot settings from the environment. Throws a message naming the variable, never its value. */
export function loadConfig(env: NodeJS.ProcessEnv): TeleproxyConfig {
  const host = env.TELEPROXY_HOST ?? "127.0.0.1"
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("TELEPROXY_HOST must be 127.0.0.1 or ::1")

  const clientToken = env.TELEPROXY_CLIENT_TOKEN ?? ""
  const publicKey = env.TELEPROXY_ACTIONS_PUBLIC_KEY
  const machineId = env.TELEPROXY_ACTIONS_MACHINE_ID
  let actions
  if (publicKey || machineId) {
    if (!publicKey || !machineId || !/^mc_[a-z0-9]{1,40}$/.test(machineId) || clientToken || env.TELEPROXY_CLIENT_TOKEN_HASHES || env.TELEPROXY_POOL_DIR)
      throw new Error("Use a dedicated upstream listener with only TELEPROXY_ACTIONS_PUBLIC_KEY and TELEPROXY_ACTIONS_MACHINE_ID for authentication")
    const key = createPublicKey(atob(publicKey))
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 Actions public key")
    actions = { key, machineId }
  }
  if (!actions && clientToken.length < 32) throw new Error("TELEPROXY_CLIENT_TOKEN must be at least 32 characters")

  const clientTokenHashes = env.TELEPROXY_CLIENT_TOKEN_HASHES?.split(",")
  if (clientTokenHashes?.some(value => !/^[0-9a-f]{64}$/.test(value)))
    throw new Error("Specify comma-separated SHA-256 client token hashes")

  const common: Listener = {
    host, clientTokenHashes, actions,
    port: integer(env, "TELEPROXY_PORT", 8318, 0, 65535),
    clientToken,
    maxTokens: integer(env, "TELEPROXY_MAX_TOKENS", 4096, 1, 1_000_000),
    timeoutMs: integer(env, "TELEPROXY_TIMEOUT_MS", 120_000, 100, 3_600_000),
  }
  const fallbackFile = env.TELEPROXY_CODEX_FALLBACK_KEY_FILE
  const fallbackPort = integer(env, "TELEPROXY_CODEX_FALLBACK_PORT", 0, 1, 65535)
  const messagesFile = env.TELEPROXY_MESSAGES_KEY_FILE
  const messagesPort = integer(env, "TELEPROXY_MESSAGES_PORT", 0, 1, 65535)
  if (env.TELEPROXY_POOL_DIR) {
    if (messagesPort || messagesFile || fallbackPort || fallbackFile || env.TELEPROXY_UPSTREAM_URL || env.TELEPROXY_UPSTREAM_KEY
      || env.TELEPROXY_UPSTREAM_KEY_FILE || (env.TELEPROXY_ROUTE && env.TELEPROXY_ROUTE !== "native"))
      throw new Error("Choose native pool or upstream mode")
    const pool = new Pool(env.TELEPROXY_POOL_DIR, env)
    if (pool.accounts.some(a => a.credentials.access_token === clientToken || a.credentials.refresh_token === clientToken))
      throw new Error("Use a separate local client token")
    return { ...common, route: "native", pool }
  }
  const upstreamKey = env.TELEPROXY_UPSTREAM_KEY ?? ""
  if (!upstreamKey) throw new Error("TELEPROXY_UPSTREAM_KEY is required")
  if (upstreamKey === clientToken) throw new Error("TELEPROXY_UPSTREAM_KEY must differ from TELEPROXY_CLIENT_TOKEN")

  let upstream: URL
  try {
    upstream = new URL(env.TELEPROXY_UPSTREAM_URL ?? "")
  } catch {
    throw new Error("TELEPROXY_UPSTREAM_URL must be an absolute URL")
  }
  if (upstream.protocol !== "https:" && !(upstream.protocol === "http:" && loopbackHosts.has(upstream.hostname))) {
    throw new Error("TELEPROXY_UPSTREAM_URL must use https, or http on a loopback host")
  }
  if (upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("TELEPROXY_UPSTREAM_URL must not carry credentials, a query or a fragment")
  }

  const upstreamAuth = env.TELEPROXY_UPSTREAM_AUTH ?? "bearer"
  if (upstreamAuth !== "bearer" && upstreamAuth !== "x-api-key") throw new Error("TELEPROXY_UPSTREAM_AUTH must be bearer or x-api-key")

  const route = (env.TELEPROXY_ROUTE ?? "native") as Route
  if (!routes.includes(route)) throw new Error(`TELEPROXY_ROUTE must be one of ${routes.join(", ")}`)

  let codexFallback
  if (fallbackPort || fallbackFile) {
    if (!fallbackPort || !fallbackFile) throw new Error("Set both TELEPROXY_CODEX_FALLBACK_PORT and TELEPROXY_CODEX_FALLBACK_KEY_FILE")
    if (route !== "native" || upstream.protocol !== "http:")
      throw new Error("Codex failover requires a native loopback HTTP upstream")
    if (fallbackPort === common.port || fallbackPort === Number(upstream.port || 80))
      throw new Error("Use a separate Codex fallback port")
    const key = privateKey(fallbackFile, "TELEPROXY_CODEX_FALLBACK_KEY_FILE")
    if (key.length < 32 || key === clientToken || key === upstreamKey)
      throw new Error("Use a separate Codex fallback token of at least 32 characters")
    codexFallback = { port: fallbackPort, key }
  }
  let messages
  if (messagesPort || messagesFile) {
    if (!messagesPort || !messagesFile) throw new Error("Set both TELEPROXY_MESSAGES_PORT and TELEPROXY_MESSAGES_KEY_FILE")
    if (route !== "native" || upstream.protocol !== "http:") throw new Error("Split routing requires a native loopback HTTP upstream")
    if ([common.port, Number(upstream.port || 80), fallbackPort].includes(messagesPort)) throw new Error("Use a separate Messages port")
    const key = privateKey(messagesFile, "TELEPROXY_MESSAGES_KEY_FILE")
    if (key.length < 32 || key === clientToken || key === codexFallback?.key) throw new Error("Use a private Messages token of at least 32 characters")
    messages = { port: messagesPort, key }
  }
  return { ...common, upstream, upstreamKey, upstreamAuth, route, codexFallback, messages }
}

function privateKey(file: string, name: string) {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info?.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new Error(`Use a private, owner-only ${name}`)
  return readFileSync(file, "utf8").trim()
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === "") return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`)
  return value
}
