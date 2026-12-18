// The owner's agent room in Drop: one WebSocket that tells this computer when its feed has something new, so the
// feed reader asks Drop only then. ViteHub Realtime's notice client keeps it open and reconnects with backoff.
import { connectRealtimeNotices } from "@vite-hub/realtime/client/notices"

// A socket that stays open this long counts as working, so its next drop starts the count of failures again.
const STEADY_MS = 30_000

/**
 * Joins `room` at `origin` as `self`, signed in with `token`. `onChange(notice)` runs with `true` for each feed
 * notice and with `false` for each status change. After `tries` connections in a row that fail or close within
 * 30 s, it closes for good and `failed()` says so, so a Drop that refuses the socket isn't asked every few seconds.
 */
export function joinDropRoom({ origin, room, self, token, onChange, tries = 3 }) {
  const socket = connectRealtimeNotices("agent", room, { origin, params: self, headers: { authorization: `Bearer ${token}` } })
  let misses = 0
  let openedAt = 0
  let failed = false
  socket.onStatus(status => {
    if (status === "connected") openedAt = Date.now()
    if (status === "disconnected") {
      misses = openedAt && Date.now() - openedAt >= STEADY_MS ? 1 : misses + 1
      openedAt = 0
      if (misses >= tries) {
        failed = true
        socket.destroy()
      }
    }
    onChange(false)
  })
  socket.onNotice(body => {
    if (body?.type === "feed") onChange(true)
  })
  return {
    connected: () => !failed && socket.status() === "connected",
    failed: () => failed,
    close: () => socket.destroy(),
  }
}
