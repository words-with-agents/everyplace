/** The path Drop's consent page returns to. It is a shell like the embed: no sign-in, no Everyplace data. */
export const DROP_CONNECT_PATH = "/link/drop"

/** The Drop most people use. It matches `DEFAULT_ORIGIN` in the CLI's link-connect.mjs. */
export const DEFAULT_DROP_ORIGIN = "https://drop.vitehub.dev"

const LOCAL_HOSTS = ["localhost", "127.0.0.1"]
const PENDING_KEY = "everyplace-drop-connect"

/** The Drop address a link names: https, or http on this computer, with no login, path, query or fragment. Null otherwise. */
export function parseDropOrigin(value: unknown): string | null {
  const url = typeof value === "string" ? URL.parse(value) : null
  if (!url || (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.includes(url.hostname)))) return null
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null
  return url.origin
}

/**
 * The address the page may go to for Drop's consent page: on the Drop the person saw, and asking only for its
 * agent feed. A computer that is not theirs could otherwise send them to approve something else.
 */
export function safeAuthorizeUrl(value: unknown, origin: string): string | null {
  const url = typeof value === "string" ? URL.parse(value) : null
  const resources = url?.searchParams.getAll("resource") ?? []
  return url?.origin === origin && resources.length === 1 && resources[0] === `${origin}/api/agent/feed` ? url.href : null
}

export type DropReturn =
  | { kind: "code", state: string, code: string, iss: string | null }
  | { kind: "denied", state: string }
  | { kind: "none" }

/** What Drop's redirect carried: a code, a refusal, or nothing for a page opened from a link. */
export function readReturn(search: string): DropReturn {
  const query = new URLSearchParams(search)
  const state = query.get("state")
  if (!state) return { kind: "none" }
  const code = query.get("code")
  if (code) return { kind: "code", state, code, iss: query.get("iss") }
  return query.has("error") ? { kind: "denied", state } : { kind: "none" }
}

export interface PendingConnect { machineId: string, state: string, origin: string }

/** Which computer started the sign-in, kept for this tab only so the page can find it again on the way back. */
export const pendingConnect = {
  save: (pending: PendingConnect) => sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending)),
  read(): PendingConnect | null {
    try {
      const value = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "null")
      return typeof value?.machineId === "string" && typeof value.state === "string" && typeof value.origin === "string" ? value : null
    } catch {
      return null
    }
  },
  clear: () => sessionStorage.removeItem(PENDING_KEY),
}

let held: DropReturn = { kind: "none" }

/** Keeps the return in memory, for the page to take once it has mounted. */
export const holdReturn = (value: DropReturn) => { held = value }
export function takeReturn() {
  const value = held
  held = { kind: "none" }
  return value
}
