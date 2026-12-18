/** One app a paired computer is connected to, as its `connect.status` reports it. */
export interface ConnectedApp {
  origin: string
  enabled: boolean
  starts: boolean
  /** The app's push socket is open, so it reaches the computer at once. */
  live: boolean
  lastPollAt: string | null
  error: string | null
  /** Why the computer stopped reading on its own. Turning listening on, or connecting again, clears it. */
  stopped: "sign_in" | "not_admin" | null
}

export interface Listening { words: string, tone: "default" | "muted" | "error", reconnect: boolean }

/** Whether the computer reads the app now, in plain words, and whether connecting again is the fix. `ago` words a time. */
export function listening(app: ConnectedApp, ago: (at: number) => string): Listening {
  if (app.stopped === "sign_in") return { words: "Stopped: the app no longer accepts this computer's sign-in. Sign in again.", tone: "error", reconnect: true }
  if (app.stopped === "not_admin") return { words: "Stopped: this account doesn't have permission in this app. Sign in with another account.", tone: "error", reconnect: true }
  if (!app.enabled) return { words: "Not listening.", tone: "muted", reconnect: false }
  if (app.live) return { words: "Listening live.", tone: "default", reconnect: false }
  const last = app.lastPollAt ? `Last checked ${ago(Date.parse(app.lastPollAt))}.` : "Not checked yet."
  if (app.error) return { words: `Listening, but the last check failed: ${app.error} ${last}`, tone: "error", reconnect: false }
  return { words: `Listening. ${last}`, tone: "default", reconnect: false }
}
