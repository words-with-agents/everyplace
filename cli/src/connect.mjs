// Everyplace Connect's machine half and ViteHub Realtime's notice client. The release bundles this file, because the
// CLI installs neither package.
import { connectRealtimeNotices } from "@vite-hub/realtime/client/notices"

export { begin, connectState, exchange, parseAppOrigin, startConnect } from "everyplace-connect/machine"

/** Joins an app's agent room, which pushes a notice when the feed has something new. */
export const joinRoom = ({ origin, room, params, headers }) => connectRealtimeNotices("agent", room, { origin, params, headers })
