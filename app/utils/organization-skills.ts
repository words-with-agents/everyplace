import type { OrganizationMembers, OrganizationRole } from "../../shared/organizations"

export function memberPermissions(actor: OrganizationRole, people: Pick<OrganizationMembers, "selfId" | "members">, member: OrganizationMembers["members"][number]) {
  const self = member.id === people.selfId
  const lastOwner = member.role === "owner" && !people.members.some(m => m.role === "owner" && m.id !== member.id)
  return {
    self,
    canChange: !lastOwner && actor === "owner",
    canRemove: !lastOwner && (self || actor === "owner" || (actor === "admin" && member.role === "member")),
  }
}
