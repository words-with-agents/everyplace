import { useAuth } from "vite-hub/auth/server"
import { requireRateLimit } from "vite-hub/rate-limit"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { claimDevice } from "../../utils/everyplace"
import { PairBody } from "../../utils/everyplace-schemas"

/**
 * Called by `everyplace pair` with no session and the device code of a request a person approves. One nobody approved
 * yet answers `{ pending: true }` so the computer asks again.
 */
export default defineValidatedHandler({
  validate: { body: PairBody },
  async handler(event) {
    // The device code is long and its holder asks every few seconds.
    await requireRateLimit(event, "pair-device", { limit: 60, window: "1m" })
    const { deviceCode, name, skillsOnly } = await event.req.json()
    event.res.headers.set("cache-control", "no-store")
    return claimDevice(db, useAuth(event).api, deviceCode, name, skillsOnly)
  },
})
