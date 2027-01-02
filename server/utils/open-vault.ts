import type { H3Event } from "h3"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { useRateLimit } from "vite-hub/rate-limit"
import type { Caller } from "./service-access.ts"
import { serviceVault } from "./service-vault.ts"

/** The vault of this server, for whoever makes this request. */
export const openVault = (event: H3Event, caller: Caller) => serviceVault({
  db,
  keys: () => useServerEnv(event).everyplace.servicesKeys.unseal(),
  members: () => useServerEnv(event).everyplace.members.unseal(),
  operators: () => useServerEnv(event).everyplace.productAdmins.unseal(),
  origin: event.url.origin,
  async mayGoOut(userId) {
    const [limit] = await useRateLimit("services", { limit: 120, window: "1m" }).check(userId)
    if (limit && limit.code !== "RATE_LIMIT_LIMITED") throw limit
    return !limit
  },
}, caller)
