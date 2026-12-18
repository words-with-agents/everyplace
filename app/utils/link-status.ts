import type { ConnectionStatus } from "fleetlink/stream"
import type { NetworkPermission, RouteEndpoint } from "fleetlink/routes"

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

const REFUSALS: Record<string, string> = {
  "host:text_empty": "Write something before sending.",
  "host:text_nul": "The message holds a character an agent cannot take.",
  "host:text_too_long": "The message is longer than 32 KB.",
  "host:session_busy": "This session is still working on the last message. Send again when it finishes.",
  "host:send_unsupported": "This session cannot take messages from here.",
  "host:session_unknown": "The machine no longer has this session.",
  "host:adapter_failed": "The agent on the machine did not take the message.",
}

/** Why the machine refused a send, in a plain sentence, or null when it was not the machine's own refusal. */
export const sendRefusal = (code: string) => REFUSALS[code] ?? null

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

/** What to do about the browser's local network permission while a machine is out of reach, or null when it is not in the way. */
export function networkAccessNote(access: NetworkPermission["state"] | null) {
  if (access === "prompt") return "Your browser may ask to reach devices on your local network. Choose Allow so this page can reach the machine."
  if (access === "denied") return "This browser blocks Everyplace from your local network. Allow it in this site's settings, next to the address, and try again."
  return null
}

/**
 * Whether a live view keeps following its newest line after a scroll event. The reader is at the bottom,
 * or still following and did not move up: a page that grew since the last jump is not the reader leaving.
 */
export const followsNewest = ({ following, top, lastTop, atBottom }: { following: boolean, top: number, lastTop: number, atBottom: boolean }) =>
  atBottom || (following && top >= lastTop)

const FAILURES: Record<string, string> = {
  no_route: "Couldn’t reach your computer. Check that Everyplace is running on it and that this device is on the same Tailscale network.",
}

/** A failure in plain words when we know what it means, otherwise the message as it came. */
export const failureWords = (code: string, message?: string) => FAILURES[code] ?? message ?? "Failed"
