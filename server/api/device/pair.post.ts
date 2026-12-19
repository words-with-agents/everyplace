import { requireRateLimit } from "vite-hub/rate-limit"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { claimDevice, claimPairing } from "../../utils/everyplace"
import { PairBody } from "../../utils/everyplace-schemas"

/**
 * Called by `everyplace pair` with no session. The credential is a one-use code or the device code of an approved
 * request; a device code that nobody approved yet answers `{ pending: true }` so the computer asks again.
 */
export default defineValidatedHandler({
  validate: { body: PairBody },
  async handler(event) {
    const body = await event.req.json()
    // A code can be guessed; a device code is long and its holder asks every few seconds.
    if ("deviceCode" in body) await requireRateLimit(event, "pair-device", { limit: 60, window: "1m" })
    else await requireRateLimit(event, "pair-computer", { limit: 10, window: "1m" })
    event.res.headers.set("cache-control", "no-store")
    return "deviceCode" in body
      ? claimDevice(db, body.deviceCode, body.name, body.skillsOnly)
      : claimPairing(db, body.code, body.name, body.skillsOnly)
  },
})
