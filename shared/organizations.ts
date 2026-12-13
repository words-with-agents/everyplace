export type OrganizationAction = import("valibot").InferOutput<typeof import("../server/utils/organization-actions.ts").OrganizationActionBody>
export type OrganizationRole = Extract<OrganizationAction, { action: "invite" }>["role"]

interface Organization {
  slug: string
  role: OrganizationRole
}
export interface OrganizationList {
  organizations: Organization[]
  invitations: (Organization & { id: string; from: string })[]
  cliTokens: { id: string; createdAt: number }[]
}
export interface OrganizationMembers {
  selfId: string
  members: { id: string; email: string; role: OrganizationRole }[]
  invitations: { id: string; email: string; role: OrganizationRole }[]
  tokens: { id: string; name: string; itemIds: string[] }[]
}
