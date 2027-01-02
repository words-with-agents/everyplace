import { setTimeout as sleep } from "node:timers/promises"
import { unreached, UnreadableAnswer } from "./usage/failure.mjs"

// The client id and scope Better Auth stores for `everyplace pair`. shared/device-pairing.ts holds the server's copy.
const CLIENT_ID = "everyplace-cli"
const SKILLS_ONLY_SCOPE = "skills-only"
// shared/device-pairing.ts: how long a request lasts and how often to ask, for a computer that only got the device code.
const DEVICE_CODE_TTL_S = 600
const DEVICE_POLL_INTERVAL_S = 3

/** Asks Everyplace for a device code and shows where a person approves `computer`. */
export async function startDevicePair({ server, skillsOnly, post, log, computer = "this computer" }) {
  const { device_code: deviceCode, user_code: userCode, verification_uri_complete: url, expires_in: expiresIn, interval } =
    await post(server, "/api/auth/device/code", { client_id: CLIENT_ID, ...(skillsOnly && { scope: SKILLS_ONLY_SCOPE }) })
  const link = new URL(url)
  if (link.origin !== new URL(server).origin) throw new Error("Everyplace sent an approval page on another site. Pairing stopped.")
  log(`Open ${link.href} and approve ${computer}.`)
  log(`Check that the page shows the code ${userCode.slice(0, 4)}-${userCode.slice(4)}.`)
  return { deviceCode, expiresIn, interval }
}

/**
 * Asks until a person approved `deviceCode` and returns the computer's token. The approval chooses the workspace; this
 * computer never holds a user session, only the token it gets at the end.
 */
export async function waitForApproval({ server, deviceCode, name, skillsOnly, post, expiresIn = DEVICE_CODE_TTL_S, interval = DEVICE_POLL_INTERVAL_S, wait = sleep, now = Date.now }) {
  const deadline = now() + expiresIn * 1000
  let lost
  for (let remaining = deadline - now(); remaining > 0; remaining = deadline - now()) {
    lost = undefined
    // A poll the network dropped says nothing about the approval, so the next one asks again.
    const signal = AbortSignal.timeout(Math.min(10_000, remaining))
    const paired = await post(server, "/api/device/pair", { deviceCode, name, skillsOnly }, undefined, undefined, signal).catch((error) => {
      if (!unreached(error)) throw error
      lost = error
      return { pending: true }
    })
    if (paired?.pending !== true) {
      if (![paired?.token, paired?.machineId, paired?.workspaceId].every(value => typeof value === "string" && value.trim())) throw new UnreadableAnswer()
      return paired
    }
    const delay = Math.min(interval * 1000, deadline - now())
    if (delay > 0) await wait(delay)
  }
  if (lost) throw new Error(`Could not reach ${server} to finish pairing (${lost.message}). Run everyplace pair again.`)
  throw new Error("Nobody approved this computer in time. Run everyplace pair again.")
}

export async function devicePair(options) {
  return waitForApproval({ ...options, ...await startDevicePair(options) })
}
