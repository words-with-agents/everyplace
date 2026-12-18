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
  if (app.stopped === "sign_in") return { words: "Stopped: the app no longer accepts this computer's sign-in.", tone: "error", reconnect: true }
  if (app.stopped === "not_admin") return { words: "Stopped: this account may not read the agent feed. Sign in with one that may.", tone: "error", reconnect: true }
  if (!app.enabled) return { words: "Not listening.", tone: "muted", reconnect: false }
  if (app.live) return { words: "Listening, connected now.", tone: "default", reconnect: false }
  const last = app.lastPollAt ? `Last read ${ago(Date.parse(app.lastPollAt))}.` : "No read yet."
  if (app.error) return { words: `Listening, but the last read failed: ${app.error} ${last}`, tone: "error", reconnect: false }
  return { words: `Listening. ${last}`, tone: "default", reconnect: false }
}
