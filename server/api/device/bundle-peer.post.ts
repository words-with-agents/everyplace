import { useAuth } from "vite-hub/auth/server"
import { defineValidatedHandler } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { machineFromToken, verifyBundlePeer } from "../../utils/everyplace"
import { BundlePeer } from "../../utils/everyplace-schemas"

export default defineValidatedHandler({
  validate: { body: BundlePeer },
  async handler(event) {
    event.res.headers.set("cache-control", "no-store")
    const source = await machineFromToken(db, useAuth(event).api, event.req.headers.get("authorization"))
    return verifyBundlePeer(db, source, await event.req.json(), useServerEnv(event).auth.secret.unseal())
  },
})
