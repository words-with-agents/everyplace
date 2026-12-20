import { betterAuth } from "better-auth"
import { APIError } from "better-auth/api"
import { createAccessControl } from "better-auth/plugins/access"
import { organization } from "better-auth/plugins/organization"
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access"
import { HTTPError } from "h3"
import type { MachineKeys } from "./machine-keys.ts"

/**
 * Better Auth's organization plugin owns organizations, members and invitations. Everyplace calls its endpoints from
 * the server only, through `/api/workspaces/:id/organizations`, which adds the stricter admin rules and the skill
 * library on top. So the plugin's own HTTP paths stay disabled.
 */
const ac = createAccessControl({ ...defaultStatements, apiKey: ["create", "read", "update", "delete"] })
const apiKeys = { apiKey: ["create", "read", "update", "delete"] } as const

/** The plugin's default roles, where owners and admins also manage the organization's agent tokens. */
export const organizationRoles = {
  owner: ac.newRole({ ...ownerAc.statements, ...apiKeys }),
  admin: ac.newRole({ ...adminAc.statements, ...apiKeys }),
  member: ac.newRole(memberAc.statements),
}

export const organizationPlugin = () => organization({
  ac,
  roles: organizationRoles,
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

/**
 * `auth.api`, and the request headers that carry the caller's session: the plugin reads the session from them. A CLI
 * token in `Authorization` stands in for that session (`apiKeys()`).
 */
export interface OrganizationAuth {
  api: OrganizationApi & MachineKeys
  headers(): Promise<Headers>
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
