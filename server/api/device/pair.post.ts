import { requireRateLimit } from "vite-hub/rate-limit"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { claimPairing } from "../../utils/loadout"
import { PairBody } from "../../utils/loadout-schemas"

/** Called by `everyplace pair` with no session: the one-use code is the credential. */
export default defineValidatedHandler({
  validate: { body: PairBody },
  async handler(event) {
    await requireRateLimit(event, "pair-computer", { limit: 10, window: "1m" })
    const { code, name } = await event.req.json()
    event.res.headers.set("cache-control", "no-store")
    return claimPairing(db, code, name)
  },
})
