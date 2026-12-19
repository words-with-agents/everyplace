import { createAccessControl } from "better-auth/plugins/access"
import { workspaceViews } from "../../shared/workspace-routes.ts"
import type { AuthAccessPolicy } from "vite-hub/auth"
import type { useServerEnv } from "vite-hub/env"

/** Which ways in this deployment offers. A provider is on once its client id and secret are both set. */
export function authProviders(env: ReturnType<typeof useServerEnv>) {
  const github = Boolean(env.auth.github.clientId.unseal() && env.auth.github.clientSecret.unseal())
  const google = Boolean(env.auth.google.clientId.unseal() && env.auth.google.clientSecret.unseal())
  // A passkey made without GitHub or Google proves nobody's email, so it can only create an account when the
  // deployment lets anyone in. Passkeys added from the account menu work either way.
  const passkeySignup = parseMembers(env.everyplace.members.unseal()).size === 0
  return { github, google, passkey: true, passkeySignup }
}

// New dashboard pages stay private until a role explicitly grants them.
const access = createAccessControl({ dashboard: workspaceViews })
const member = access.newRole({
  dashboard: ["home", "computers", "skills", "add-skill", "connections", "models", "webhooks", "tasks", "scripts", "instructions", "usage", "history", "doctor", "feedback"],
})
const operator = access.newRole({ dashboard: [...member.statements.dashboard, "teleproxy"] })
// The `/link` playground is for product administrators (`EVERYPLACE_PRODUCT_ADMINS`) only.
const admin = access.newRole({ dashboard: [...member.statements.dashboard, "link"] })
const adminOperator = access.newRole({ dashboard: [...operator.statements.dashboard, "link"] })

export function isListedUser(userId: string, users: string) {
  return !!userId && users.split(",").some(id => id.trim() === userId)
}

export function dashboardRole(userId: string, teleproxyUsers: string, productAdmins = "") {
  const teleproxy = isListedUser(userId, teleproxyUsers)
  if (isListedUser(userId, productAdmins)) return teleproxy ? adminOperator : admin
  return teleproxy ? operator : member
}

export function canUseTeleproxy(userId: string, users: string) {
  return dashboardRole(userId, users).authorize({ dashboard: ["teleproxy"] }).success
}

export function parseMembers(raw: string) {
  return new Set(
    raw
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  )
}

/** `isMember()` for a list that `parseMembers()` already read. */
export function isAllowedMember(person: { email: string; emailVerified?: boolean | null }, allowed: ReadonlySet<string>) {
  if (!allowed.size) return true
  return Boolean(person.emailVerified) && allowed.has(person.email.toLowerCase())
}

/**
 * Whether this person may have an account. `EVERYPLACE_MEMBERS` lists the emails allowed in; empty lets anyone in, each
 * with their own workspace. Only an email a sign-in method verified counts, so nobody gets in by typing an address.
 */
export function isMember(person: { email: string; emailVerified?: boolean | null }, env: ReturnType<typeof useServerEnv>) {
  return isAllowedMember(person, parseMembers(env.everyplace.members.unseal()))
}

export function memberPolicy(raw: string): AuthAccessPolicy | undefined {
  const allowed = parseMembers(raw)
  if (!allowed.size) return
  return { allow: ({ user }) => Boolean(user.emailVerified) && allowed.has(user.email.toLowerCase()), recheck: "0s" }
}
