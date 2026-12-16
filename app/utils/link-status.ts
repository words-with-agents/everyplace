import type { ConnectionStatus } from "fleetlink/stream"
import type { RouteEndpoint } from "fleetlink/routes"

const ROUTES: Record<string, string> = {
  "loopback": "Loopback",
  "tailscale": "Tailscale",
  "quick-tunnel": "Cloudflare quick tunnel",
  "managed-tunnel": "Cloudflare tunnel",
}

export const routeName = (id: string) => ROUTES[id] ?? id

const BLOCKED: Record<string, string> = {
  session_revoked: "the machine revoked this device",
  session_invalid: "the machine no longer knows this device",
  machine_mismatch: "a different machine answered",
  key_mismatch: "this browser's key does not match the pairing",
}

const seconds = (ms: number) => `${Math.max(1, Math.ceil(ms / 1000))} s`

/** The connection state in plain words, e.g. "Reconnecting, attempt 3, in 4 s". */
export function describeStatus(status: ConnectionStatus, now: number) {
  if (status.state === "open") return "Connected"
  if (status.state === "closed") return "Closed"
  if (status.state === "blocked") {
    const code = status.error?.code ?? "session_invalid"
    return `Blocked: ${BLOCKED[code] ?? code}`
  }
  if (status.state === "backoff") {
    const wait = status.retryAt === null ? "" : `, in ${seconds(status.retryAt - now)}`
    return `Reconnecting, attempt ${status.attempt + 1}${wait}`
  }
  return status.attempt ? `Connecting, attempt ${status.attempt + 1}` : "Connecting"
}

/** `online` for an open connection, `offline` for blocked or closed, nothing while it is still trying. */
export function statusDot(status: ConnectionStatus) {
  if (status.state === "open") return "online"
  if (status.state === "blocked" || status.state === "closed") return "offline"
  return undefined
}

const isLoopbackUrl = (url: string) => /^http:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?$/.test(new URL(url).origin)

/**
 * What to tell someone whose page is on HTTPS while the machine route is plain HTTP on loopback.
 * Chrome and Firefox treat loopback as secure; Safari blocks the request as mixed content.
 */
export function mixedContentNote(pageProtocol: string, endpoint: RouteEndpoint | null, failedCode: string | null) {
  if (pageProtocol !== "https:" || !endpoint || !isLoopbackUrl(endpoint.httpUrl)) return null
  if (failedCode === "probe_failed" || failedCode === "no_route")
    return "The browser blocked this HTTPS page from calling http on loopback. Pair through Tailscale or a tunnel instead."
  return "This HTTPS page calls plain http on loopback. Chrome and Firefox allow it; Safari blocks it, so use Tailscale or a tunnel there."
}
