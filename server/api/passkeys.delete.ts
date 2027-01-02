import { defineHandler } from "h3"
import { requireAuth } from "vite-hub/auth/server"
import { db } from "vite-hub/database"
import { useServerEnv } from "vite-hub/env"
import { removeLostPasskeys } from "../utils/lost-passkeys"

/** Removes the passkeys that a person lost, with everything connected to their account. */
export default defineHandler(async event =>
  removeLostPasskeys(db, (await requireAuth(event)).session, () => useServerEnv(event).everyplace.servicesKeys.unseal()))
