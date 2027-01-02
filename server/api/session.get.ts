// Public on purpose: signed out, it answers `user: null` and the ways in, which the sign-in card needs.
import { defineHandler } from "h3"
import { useAuth } from "vite-hub/auth/server"
import { useServerEnv } from "vite-hub/env"
import { authProviders, dashboardRole } from "../utils/access"

export default defineHandler(async (event) => {
  event.res.headers.set("cache-control", "private, no-store")
  const env = useServerEnv(event)
  const session = await useAuth(event).api.getSession({ headers: event.req.headers })
  const user = session?.user
  return {
    user: user ? {
      id: user.id, name: user.name, email: user.email, image: user.image ?? null,
      emailVerified: user.emailVerified,
      views: dashboardRole(user.id, env.everyplace.teleproxyUsers.unseal(), env.everyplace.productAdmins.unseal()).statements.dashboard,
    } : null,
    providers: authProviders(env),
    ...(env.everyplace.services === "on" ? { services: true as const } : {}),
  }
})
