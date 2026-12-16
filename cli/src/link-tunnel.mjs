import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { createTunnelAllocator, ensureCloudflared, managedTunnelRoute, quickTunnelRoute } from "fleetlink/tunnels"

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

const keyOf = key => JSON.stringify([key.owner, key.machineId])

/** A fleetlink `TunnelStore` in a JSON file, written whole with a rename after each change. One process per file. */
function fileTunnelStore(path) {
  let saved = []
  try {
    saved = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const rows = new Map(saved.map(row => [keyOf(row), row]))
  let counter = 0
  const save = () => {
    const temp = `${path}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify([...rows.values()]), { mode: 0o600 })
    renameSync(temp, path)
  }
  const update = (key, patch) => {
    const row = rows.get(keyOf(key))
    if (!row) return null
    rows.set(keyOf(key), { ...row, ...patch, generation: `${Date.now()}.${counter += 1}` })
    save()
    return rows.get(keyOf(key)).generation
  }
  const live = row => !(row.tunnelId === null && row.readyAt !== null)
  return {
    rows: () => [...rows.values()],
    get: async key => rows.get(keyOf(key)) ?? null,
    async reserve(input) {
      if (!rows.has(keyOf(input))) {
        rows.set(keyOf(input), { owner: input.owner, machineId: input.machineId, hostname: input.hostname, tunnelName: input.tunnelName, tunnelId: null, dnsRecordId: null, readyAt: null, generation: `${Date.now()}.${counter += 1}` })
        save()
      }
      return rows.get(keyOf(input))
    },
    countByOwner: async owner => [...rows.values()].filter(row => row.owner === owner && live(row)).length,
    recordTunnel: async ({ tunnelId, ...key }) => void update(key, { tunnelId }),
    recordDns: async ({ dnsRecordId, ...key }) => void update(key, { dnsRecordId }),
    markReady: async ({ at, ...key }) => void update(key, { readyAt: at }),
    async claimRelease({ tunnelId, generation, ...key }) {
      const row = rows.get(keyOf(key))
      if (row?.tunnelId !== tunnelId || row.generation !== generation) return false
      update(key, { tunnelId: null })
      return true
    },
    claimDeprovision: async ({ generation, ...key }) => rows.get(keyOf(key))?.generation === generation ? update(key, {}) : null,
    async removeClaimed({ generation, ...key }) {
      if (rows.get(keyOf(key))?.generation !== generation) return false
      rows.delete(keyOf(key))
      save()
      return true
    },
  }
}

const allocatorFor = (dir, env, recorder) => {
  const config = managedConfig(env)
  const store = fileTunnelStore(join(dir, "tunnels.json"))
  return { store, allocator: createTunnelAllocator({ ...config, store, trace: recorder }) }
}

/**
 * The route a `--tunnel` mode publishes the public listener through. A managed tunnel is provisioned
 * here, on every start: the allocation is reused, and its connector token is never stored.
 * `options` carries `probe`, `readyTimeoutMs` and `backoff` through to fleetlink.
 */
export async function tunnelRoute(mode, { dir, env, recorder, origin, machineId, options = {} }) {
  const cloudflared = async () => (await ensureCloudflared({ dir })).path
  if (mode === "quick") return quickTunnelRoute({ cloudflared, ...options })
  const { allocator } = allocatorFor(dir, env, recorder)
  const { hostname, connectorToken } = await allocator.provision({ owner: OWNER, machineId, origin })
  return managedTunnelRoute({ cloudflared, hostname, connectorToken, origin, ...options })
}

/** Deletes every managed tunnel and DNS record this machine holds. Returns the hostnames it released. */
export async function releaseTunnels({ dir, env }) {
  const { store, allocator } = allocatorFor(dir, env)
  const released = []
  for (const row of store.rows()) {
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
