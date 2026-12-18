import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import { createTunnelAllocator, ensureCloudflared, fileTunnelStore, managedTunnelRoute, quickTunnelRoute } from "fleetlink/tunnels"

// Cloudflare tunnels for `everyplace link serve`, and the check that keeps Tailscale mappings we did not make.

const CLOUDFLARE_ENV = ["EVERYPLACE_LINK_CF_ACCOUNT_ID", "EVERYPLACE_LINK_CF_ZONE_ID", "EVERYPLACE_LINK_CF_API_TOKEN", "EVERYPLACE_LINK_CF_BASE_DOMAIN"]
const OWNER = "everyplace-link"

/** The allocator's settings from the environment. The API token stays in memory. */
export function managedConfig(env) {
  const missing = CLOUDFLARE_ENV.filter(name => !env[name])
  if (missing.length) throw new Error(`--tunnel managed needs ${missing.join(", ")}.`)
  const [accountId, zoneId, apiToken, baseDomain] = CLOUDFLARE_ENV.map(name => env[name])
  return { baseDomain, cloudflare: { accountId, zoneId, apiToken, ...(env.EVERYPLACE_LINK_CF_API_URL && { baseUrl: env.EVERYPLACE_LINK_CF_API_URL }) } }
}

/**
 * The user's own hostname and connector token, when set. Both or neither: one without the other is an
 * error that names the missing variable. With both, no allocator and no Cloudflare API are involved.
 */
export function ownTunnel(env) {
  const [hostname, connectorToken] = [env.EVERYPLACE_LINK_TUNNEL_HOSTNAME, env.EVERYPLACE_LINK_TUNNEL_TOKEN]
  if (!hostname && !connectorToken) return null
  if (!hostname) throw new Error("--tunnel managed needs EVERYPLACE_LINK_TUNNEL_HOSTNAME when EVERYPLACE_LINK_TUNNEL_TOKEN is set.")
  if (!connectorToken) throw new Error("--tunnel managed needs EVERYPLACE_LINK_TUNNEL_TOKEN when EVERYPLACE_LINK_TUNNEL_HOSTNAME is set.")
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(hostname)) throw new Error("EVERYPLACE_LINK_TUNNEL_HOSTNAME must be a bare hostname such as tunnel.example, with no scheme, path, port or spaces.")
  return { hostname, connectorToken }
}

const allocatorFor = async (dir, env, recorder) => {
  const config = managedConfig(env)
  const store = await fileTunnelStore(join(dir, "tunnels.json"))
  return { store, allocator: createTunnelAllocator({ ...config, store, trace: recorder }) }
}

/**
 * The route a `--tunnel` mode publishes the public listener through. A managed tunnel is provisioned
 * here, on every start: the allocation is reused, and its connector token is never stored. A user's
 * own hostname and connector token skip the allocator and the Cloudflare API.
 * `options` carries `probe`, `readyTimeoutMs` and `backoff` through to fleetlink.
 */
export async function tunnelRoute(mode, { dir, env, recorder, origin, machineId, options = {} }) {
  const cloudflared = async () => (await ensureCloudflared({ dir })).path
  if (mode === "quick") return quickTunnelRoute({ cloudflared, ...options })
  const own = ownTunnel(env)
  if (own) return managedTunnelRoute({ cloudflared, ...own, origin, ...options })
  const { allocator } = await allocatorFor(dir, env, recorder)
  const { hostname, connectorToken } = await allocator.provision({ owner: OWNER, machineId, origin })
  return managedTunnelRoute({ cloudflared, hostname, connectorToken, origin, ...options })
}

/** Deletes every managed tunnel and DNS record this machine holds. Returns the hostnames it released. */
export async function releaseTunnels({ dir, env }) {
  const { store, allocator } = await allocatorFor(dir, env)
  const released = []
  for (const row of await store.list()) {
    if (await allocator.deprovision(row)) released.push(row.hostname)
  }
  return released
}

/**
 * True when `tailscale serve` already maps `port` to something other than `origin`. False when
 * Tailscale cannot answer, so its route reports why.
 */
export async function tailscalePortTaken(port, origin) {
  let status
  try {
    status = JSON.parse((await promisify(execFile)("tailscale", ["serve", "status", "--json"], { timeout: 1500 })).stdout || "{}")
  } catch {
    return false
  }
  const web = Object.entries(status.Web ?? {}).filter(([host]) => host.endsWith(`:${port}`))
  if (!status.TCP?.[port] && !web.length) return false
  const ours = `http://${origin.host}:${origin.port}`
  return !web.length || web.some(([, site]) => Object.values(site.Handlers ?? {}).some(handler => handler.Proxy !== ours))
}
