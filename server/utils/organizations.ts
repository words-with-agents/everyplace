import { organizationSkills } from "./skill-library.ts"
import { installOrganizationSkill, updateOrganizationSkills } from "./organization-install.ts"
import { defaultRoles } from "better-auth/plugins/organization/access"
import { and, eq, exists, gt, inArray, isNull, lte, ne, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OrganizationAction, OrganizationRole } from "../../shared/organizations.ts"
import { invitation, member, organization, user } from "../databases/default/auth.ts"
import { everyplaceItems as items, everyplaceWorkspaces, organizationTokens as tokens } from "../databases/default/everyplace.ts"
import { type Db, isUniqueViolation, newId, sha256 } from "./everyplace.ts"

const forbidden = () => new HTTPError({ status: 403, message: "You cannot perform this organization action." })
const unavailable = () => new HTTPError({ status: 404, message: "Organization, member or invitation unavailable." })

async function issue(db: Db, workspaceId: string, name: string, itemIds?: string[]) {
  const token = "ep_" + crypto.randomUUID() + crypto.randomUUID()
  const id = newId("ot_")
  await db.insert(tokens).values({ id, workspaceId, name, itemIds, tokenHash: await sha256(token), createdAt: Date.now() })
  return { id, token }
}

async function revoke(db: Db, workspaceId: string, tokenId: string) {
  await db.delete(tokens).where(and(eq(tokens.workspaceId, workspaceId), eq(tokens.id, tokenId)))
  return { ok: true }
}

const pendingInvitations = () => and(eq(invitation.status, "pending"), gt(invitation.expiresAt, new Date()))

export async function organizationDirectory(db: Db, userId: string, verifiedEmail: string | null) {
  if (!verifiedEmail) return { organizations: [], invitations: [] }
  const email = verifiedEmail.toLowerCase()
  const [organizations, invitations] = await Promise.all([
    db.select({ slug: organization.slug, role: member.role }).from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId)).where(eq(member.userId, userId)).orderBy(organization.slug),
    db.select({ id: invitation.id, slug: organization.slug, role: invitation.role, from: user.email })
      .from(invitation).innerJoin(organization, eq(organization.id, invitation.organizationId))
      .innerJoin(user, eq(user.id, invitation.inviterId)).where(and(pendingInvitations(), eq(invitation.email, email))),
  ])
  return { organizations, invitations }
}

export async function createOrganization(db: Db, userId: string, slug: string) {
  try {
    await db.insert(organization).values({
      id: newId("org_"), name: slug, slug, createdAt: new Date(), metadata: JSON.stringify({ createdBy: userId }),
    })
    return { slug, role: "owner" }
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "That organization name is taken." })
    throw error
  }
}

export async function organizationRequest(db: Db, userId: string, workspaceId: string, input: OrganizationAction) {
  const [owner] = await db.select({
    workspaceId: everyplaceWorkspaces.id,
    email: user.email,
    emailVerified: user.emailVerified,
  }).from(everyplaceWorkspaces)
    .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!owner) throw new HTTPError({ status: 404, message: "No workspace with that id." })
  if (!owner.email || !owner.emailVerified) throw new HTTPError({ status: 403, message: "Verify your email to use organizations." })
  const email = owner.email.toLowerCase()
  const pending = pendingInvitations()
  const mine = eq(member.userId, userId)
  try {
    switch (input.action) {
      case "list": {
        const [directory, cliTokens] = await Promise.all([
          organizationDirectory(db, userId, email),
          db.select({ id: tokens.id, createdAt: tokens.createdAt }).from(tokens)
            .where(and(eq(tokens.workspaceId, workspaceId), isNull(tokens.itemIds))),
        ])
        return { ...directory, cliTokens }
      }
      case "create": return createOrganization(db, userId, input.slug)
      case "accept": {
        const [accepted] = await db.insert(member).select(db.select({
          id: sql<string>`${newId("mb_")}`.as("id"), userId: sql<string>`${userId}`.as("user_id"),
          organizationId: invitation.organizationId, role: sql<string>`coalesce(${invitation.role}, 'member')`.as("role"),
          createdAt: sql<number>`${Date.now()}`.as("created_at"),
        }).from(invitation).where(and(pending, eq(invitation.id, input.invitationId), eq(invitation.email, email))))
          .returning({ id: member.id })
        if (!accepted) throw unavailable()
        return { ok: true }
      }
      case "cli-token": return await issue(db, workspaceId, "CLI")
      case "revoke-cli": return await revoke(db, workspaceId, input.tokenId)
      case "update": return await updateOrganizationSkills(db, userId, workspaceId, input)
    }

    const [self] = await db.select({ id: member.id, orgId: member.organizationId, role: member.role }).from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId)).where(and(mine, eq(organization.slug, input.slug)))
    if (!self) throw unavailable()
    const { orgId } = self
    const inOrg = eq(member.organizationId, orgId)
    const invited = and(eq(invitation.organizationId, orgId), pending)
    const canManage = defaultRoles[self.role as OrganizationRole].authorize({ member: ["update"] }).success
    const canAssign = (role: string) => self.role === "owner" || (canManage && role === "member")
    switch (input.action) {
      case "members": {
        const [members, invitations, agents] = await Promise.all([
          db.select({ id: member.id, email: user.email, role: member.role }).from(member)
            .innerJoin(user, eq(user.id, member.userId)).where(inOrg).orderBy(user.email),
          canManage ? db.select({ id: invitation.id, email: invitation.email, role: invitation.role })
            .from(invitation).where(invited) : Promise.resolve([]),
          canManage ? db.select({ id: tokens.id, name: tokens.name, itemIds: tokens.itemIds })
            .from(tokens).where(eq(tokens.workspaceId, orgId)) : Promise.resolve([]),
        ])
        return { selfId: self.id, members, invitations, tokens: agents }
      }
      case "invite": {
        if (!canAssign(input.role)) throw forbidden()
        const [existing] = await db.select({ id: member.id }).from(member).innerJoin(user, eq(user.id, member.userId))
          .where(and(inOrg, eq(sql`lower(${user.email})`, input.email)))
        if (existing) throw new HTTPError({ status: 409, message: "This account is already a member." })
        await db.delete(invitation).where(and(eq(invitation.organizationId, orgId), lte(invitation.expiresAt, new Date())))
        await db.insert(invitation).values({ id: newId("iv_"), organizationId: orgId, email: input.email,
          inviterId: userId, role: input.role, expiresAt: new Date(Date.now() + 7 * 86400_000) })
        break
      }
      case "cancel": {
        if (!canManage) throw forbidden()
        const [removed] = await db.delete(invitation).where(and(invited, eq(invitation.id, input.invitationId),
          self.role === "owner" ? undefined : eq(invitation.role, "member"))).returning({ id: invitation.id })
        if (!removed) throw unavailable()
        break
      }
      case "role":
      case "remove": {
        const match = and(inOrg, eq(member.id, input.memberId))
        const [target] = await db.select({ role: member.role }).from(member).where(match)
        if (!target) throw unavailable()
        const leaving = input.action === "remove" && self.id === input.memberId
        if (!leaving && (!canAssign(target.role) || (input.action === "role" && !canAssign(input.role)))) throw forbidden()
        const otherOwners = db.select({ id: member.id }).from(member).where(and(inOrg, ne(member.id, input.memberId), eq(member.role, "owner")))
        const keepOwner = target.role === "owner" && (input.action === "remove" || input.role !== "owner")
        const condition = and(match, eq(member.role, target.role), keepOwner ? exists(otherOwners) : undefined)
        const [changed] = input.action === "remove"
          ? await db.delete(member).where(condition).returning({ id: member.id })
          : await db.update(member).set({ role: input.role }).where(condition).returning({ id: member.id })
        if (!changed) throw new HTTPError({ status: 409, message: "Keep at least one owner. Refresh the member list." })
        break
      }
      case "agent-token": {
        if (!canManage) throw forbidden()
        const selected = await db.select({ id: items.id }).from(items)
          .where(and(eq(items.workspaceId, orgId), eq(items.kind, "skill"), inArray(items.id, input.itemIds)))
        if (selected.length !== input.itemIds.length) throw unavailable()
        return await issue(db, orgId, input.name, input.itemIds)
      }
      case "revoke-agent":
        if (!canManage) throw forbidden()
        return await revoke(db, orgId, input.tokenId)
      case "skills": return await organizationSkills(db, userId, orgId, email, canManage, input.input)
      case "install": return await installOrganizationSkill(db, workspaceId, self, input)
    }
    return { ok: true }
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "That name, membership or invitation is already in use." })
    throw error
  }
}
