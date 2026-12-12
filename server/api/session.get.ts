// Public on purpose: signed out, it answers `user: null` and the ways in, which the sign-in card needs.
import { defineHandler } from "h3"
import { useServerEnv } from "vite-hub/env"
import { authProviders, canUseTeleproxy } from "../utils/access"
import { optionalUser } from "../utils/user"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "private, no-store")
  const env = useServerEnv(event)
  const user = await optionalUser(event)
  return {
    user: user && { ...user, teleproxy: canUseTeleproxy(user.id, env.everyplace.teleproxyUsers.unseal()) },
    providers: authProviders(env),
  }
})
