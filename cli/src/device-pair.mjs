import { setTimeout as sleep } from "node:timers/promises"

// The client id Better Auth accepts for `everyplace pair`. shared/device-pairing.ts holds the server's copy.
const CLIENT_ID = "everyplace-cli"

/**
 * Asks Everyplace for a device code, shows where a person approves it and waits for the computer's token.
 * The approval chooses the workspace; this computer never holds a user session, only the token it gets at the end.
 */
export async function devicePair({ server, name, skillsOnly, post, log, wait = sleep, now = Date.now }) {
  const started = await post(server, "/api/auth/device/code", { client_id: CLIENT_ID })
  const { device_code: deviceCode, user_code: userCode, verification_uri_complete: url, expires_in: expiresIn, interval = 5 } = started
  const link = new URL(url)
  if (link.origin !== new URL(server).origin) throw new Error("Everyplace sent an approval page on another site. Pairing stopped.")
  log(`Open ${link.href} and approve this computer.`)
  log(`Check that the page shows the code ${userCode.slice(0, 4)}-${userCode.slice(4)}.`)
  const deadline = now() + expiresIn * 1000
  while (now() < deadline) {
    await wait(Math.max(1, interval) * 1000)
    const paired = await post(server, "/api/device/pair", { deviceCode, name, skillsOnly })
    if (!paired.pending) return paired
  }
  throw new Error("Nobody approved this computer in time. Run everyplace pair again.")
}
