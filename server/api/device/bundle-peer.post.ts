import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { verifyBundlePeerFromToken } from "../../utils/device-inline"
import { BundlePeer } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: BundlePeer },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    return verifyBundlePeerFromToken(db, event.req.headers.get("authorization"), await event.req.json(), useServerEnv(event).auth.secret.unseal())
  },
})
