import type { AuthAccessPolicy } from "vite-hub/auth"
import type { useServerEnv } from "vite-hub/env"

/** Which ways in this deployment offers. A provider is on once its client id and secret are both set. */
export function authProviders(env: ReturnType<typeof useServerEnv>) {
  const github = Boolean(env.auth.github.clientId.unseal() && env.auth.github.clientSecret.unseal())
  const google = Boolean(env.auth.google.clientId.unseal() && env.auth.google.clientSecret.unseal())
  // A passkey made without GitHub or Google proves nobody's email, so it can only create an account when the
  // deployment lets anyone in. Passkeys added from the account menu work either way.
  const passkeySignup = members(env).length === 0
  return { github, google, passkey: true, passkeySignup }
}

export function canUseTeleproxy(userId: string, users: string) {
  return users.split(",").some(id => id.trim() === userId)
}

const members = (env: ReturnType<typeof useServerEnv>) =>
  env.everyplace.members
    .unseal()
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)

/**
 * Whether this person may have an account. `EVERYPLACE_MEMBERS` lists the emails allowed in; empty lets anyone in, each
 * with their own workspace. Only an email a sign-in method verified counts, so nobody gets in by typing an address.
 */
export function isMember(person: { email: string; emailVerified?: boolean | null }, env: ReturnType<typeof useServerEnv>) {
  const list = members(env)
  if (!list.length) return true
  return Boolean(person.emailVerified) && list.includes(person.email.toLowerCase())
}

export function memberPolicy(env: ReturnType<typeof useServerEnv>): AuthAccessPolicy | undefined {
  if (!members(env).length) return
  return { allow: ({ user }) => isMember(user, env), recheck: "0s" }
}
