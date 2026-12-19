import { type AuthContext, betterAuth } from "better-auth"
import { APIError } from "better-auth/api"
import { makeSignature } from "better-auth/crypto"
import { organization } from "better-auth/plugins/organization"
import { HTTPError } from "h3"

/**
 * Better Auth's organization plugin owns organizations, members and invitations. Everyplace calls its endpoints from
 * the server only, through `/api/workspaces/:id/organizations`, which adds the stricter admin rules and the skill
 * library on top. So the plugin's own HTTP paths stay disabled.
 */
export const organizationPlugin = () => organization({
  creatorRole: "owner",
  invitationExpiresIn: 7 * 86400,
  requireEmailVerificationOnInvitation: true,
})

export const organizationPaths = Object.values(organizationPlugin().endpoints).map(endpoint => endpoint.path)

/** The organization endpoints of `auth.api` that Everyplace calls. */
export type OrganizationApi = Pick<
  ReturnType<typeof betterAuth<{ plugins: [ReturnType<typeof organizationPlugin>] }>>["api"],
  "createOrganization" | "createInvitation" | "acceptInvitation" | "cancelInvitation" | "updateMemberRole" | "removeMember" | "leaveOrganization"
>

/** `auth.api`, and the request headers that carry the caller's session: the plugin reads the session from them. */
export interface OrganizationAuth {
  api: OrganizationApi
  headers(): Promise<Headers>
}

/**
 * Signs `userId` in for a caller that holds an organization CLI token instead of a browser session, so the plugin's
 * member checks run the same way for both. The session exists from the first plugin call until `end()`.
 */
export function signedInAs(
  auth: { api: OrganizationApi; $context: Promise<Pick<AuthContext, "internalAdapter" | "secret" | "authCookies">> },
  userId: string,
): OrganizationAuth & { end(): Promise<void> } {
  let session: Promise<{ token: string; headers: Headers }> | undefined
  async function start() {
    const context = await auth.$context
    const { token } = await context.internalAdapter.createSession(userId)
    const value = encodeURIComponent(`${token}.${await makeSignature(token, context.secret)}`)
    return { token, headers: new Headers({ cookie: `${context.authCookies.sessionToken.name}=${value}` }) }
  }
  return {
    api: auth.api,
    headers: async () => (await (session ??= start())).headers,
    async end() {
      if (session) await (await auth.$context).internalAdapter.deleteSession((await session).token)
    },
  }
}

const conflicts = new Set([
  "ORGANIZATION_ALREADY_EXISTS", "ORGANIZATION_SLUG_ALREADY_TAKEN", "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
  "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION", "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER",
  "YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER",
])
const missing = new Set([
  "ORGANIZATION_NOT_FOUND", "MEMBER_NOT_FOUND", "INVITATION_NOT_FOUND", "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION",
])

/** Runs a plugin call and answers its errors with the statuses the app and CLI already handle: 409, 404 or 403. */
export async function organizationCall<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } catch (error) {
    if (!(error instanceof APIError)) throw error
    const code = String(error.body?.code ?? "")
    const status = conflicts.has(code) ? 409 : missing.has(code) ? 404 : 403
    throw new HTTPError({ status, message: error.body?.message ?? error.message })
  }
}
