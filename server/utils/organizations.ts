import { organizationSkills } from "./skill-library.ts"
import { installOrganizationSkill, updateOrganizationSkills } from "./organization-install.ts"
import { and, asc, desc, eq, exists, gt, sql, type SQL } from "drizzle-orm"
import { HTTPError } from "h3"
import type { OrganizationAction, OrganizationRole } from "../../shared/organizations.ts"
import { apikey, invitation, member, organization, user } from "../databases/default/auth.ts"
import { everyplaceItems as items, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { type BodyMode, type Db, type FilesMode, batchQueries, buildWorkspaceWithInventory, getWorkspaceWithInventory, initializeWorkspaces, isUniqueViolation, listWorkspacesWithLogoTags, ownWorkspace, ownWorkspaceQuery, resolveWorkspaceLogoUrls, workspaceDetailQueries } from "./everyplace.ts"
import { keysInWorkspace } from "./machine-keys.ts"
import { type OrganizationApi, type OrganizationAuth, organizationCall, organizationRoles } from "./organization-plugin.ts"

const forbidden = () => new HTTPError({ status: 403, message: "You cannot perform this organization action." })
const notFound = () => new HTTPError({ status: 404, message: "No profile with that id." })
const unavailable = () => new HTTPError({ status: 404, message: "Organization, member or invitation unavailable." })

const agentKeys = (orgId: string) => and(eq(apikey.configId, "agent"), eq(apikey.referenceId, orgId))

async function revoke(db: Db, where: SQL | undefined, tokenId: string) {
  await db.delete(apikey).where(and(where, eq(apikey.id, tokenId)))
  return { ok: true }
}

// SQLite matches the partial index invitation_pending_email_idx only when the predicate matches literally.
const pendingInvitations = () => and(sql`${invitation.status} = 'pending'`, gt(invitation.expiresAt, new Date()))

function userOrganizationsQuery(db: Db, userId: string) {
  return db.select({ slug: organization.slug, role: member.role }).from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId)).where(eq(member.userId, userId)).orderBy(organization.slug)
}

function userInvitationsQuery(db: Db, email: string, pending = pendingInvitations()) {
  return db.select({ id: invitation.id, slug: organization.slug, role: invitation.role, from: user.email })
    .from(invitation).innerJoin(organization, eq(organization.id, invitation.organizationId))
    .innerJoin(user, eq(user.id, invitation.inviterId)).where(and(pending, eq(invitation.email, email)))
}

export async function organizationDirectory(db: Db, userId: string, verifiedEmail: string | null) {
  if (!verifiedEmail) return { organizations: [], invitations: [] }
  const email = verifiedEmail.toLowerCase()
  const [organizations, invitations] = await batchQueries(db, [
    () => userOrganizationsQuery(db, userId),
    () => userInvitationsQuery(db, email),
  ] as const)
  return { organizations, invitations }
}

/** Loads the user's profiles, organizations, and invitations in a single D1 batch round-trip. */
export async function workspaceIndex(db: Db, userId: string, verifiedEmail: string | null) {
  const email = verifiedEmail?.toLowerCase() ?? null
  if (!email) {
    const found = await listWorkspacesWithLogoTags(db, userId)
    const workspaces = await resolveWorkspaceLogoUrls(db, found.length ? found : await initializeWorkspaces(db, userId))
    return { workspaces, organizations: [], invitations: [] }
  }
  const [found, organizations, invitations] = await batchQueries(db, [
    () => listWorkspacesWithLogoTags(db, userId),
    () => userOrganizationsQuery(db, userId),
    () => userInvitationsQuery(db, email),
  ] as const)
  const workspaces = await resolveWorkspaceLogoUrls(db, found.length ? found : await initializeWorkspaces(db, userId))
  return { workspaces, organizations, invitations }
}

/** Loads the user's profiles, organizations, invitations, and active workspace detail in one D1 batch round-trip. */
export async function workspaceIndexWithWorkspace(
  db: Db,
  userId: string,
  verifiedEmail: string | null,
  requestedWorkspaceId?: string | null,
  filesMode?: FilesMode,
  bodyMode?: BodyMode,
) {
  const email = verifiedEmail?.toLowerCase() ?? null
  const requested = requestedWorkspaceId || null
  const targetId = db.select({ id: everyplaceWorkspaces.id })
    .from(everyplaceWorkspaces)
    .where(eq(everyplaceWorkspaces.userId, userId))
    .orderBy(
      ...(requested ? [desc(sql`(${everyplaceWorkspaces.id} = ${requested})`)] : []),
      asc(everyplaceWorkspaces.createdAt),
      asc(everyplaceWorkspaces.name),
    )
    .limit(1)
  const workspacesQuery = () => listWorkspacesWithLogoTags(db, userId)
  const [ownQuery, itemsQuery, machinesQuery, exclusionsQuery] = workspaceDetailQueries(db, userId, targetId, filesMode, bodyMode)
  let found: Awaited<ReturnType<typeof workspacesQuery>>
  let organizations: Awaited<ReturnType<typeof userOrganizationsQuery>>
  let invitations: Awaited<ReturnType<typeof userInvitationsQuery>>
  let owned: Awaited<ReturnType<typeof ownQuery>>
  let rows: Awaited<ReturnType<typeof itemsQuery>>
  let machines: Awaited<ReturnType<typeof machinesQuery>>
  let exclusions: Awaited<ReturnType<typeof exclusionsQuery>>
  if (!email) {
    ;[found, owned, rows, machines, exclusions] = await batchQueries(db, [
      workspacesQuery,
      ownQuery,
      itemsQuery,
      machinesQuery,
      exclusionsQuery,
    ] as const)
    organizations = []
    invitations = []
  } else {
    ;[found, organizations, invitations, owned, rows, machines, exclusions] = await batchQueries(db, [
      workspacesQuery,
      () => userOrganizationsQuery(db, userId),
      () => userInvitationsQuery(db, email),
      ownQuery,
      itemsQuery,
      machinesQuery,
      exclusionsQuery,
    ] as const)
  }
  if (!found.length) {
    const workspaces = await resolveWorkspaceLogoUrls(db, await initializeWorkspaces(db, userId))
    const first = workspaces[0]
    const workspace = first ? await getWorkspaceWithInventory(db, userId, first.id, undefined, undefined, undefined, undefined, filesMode, bodyMode) : null
    return { workspaces, organizations, invitations, workspace }
  }
  const [workspaces, workspace] = await Promise.all([
    resolveWorkspaceLogoUrls(db, found),
    owned[0] ? buildWorkspaceWithInventory(db, owned[0], rows, machines, exclusions) : Promise.resolve(null),
  ])
  return { workspaces, organizations, invitations, workspace }
}

export async function createOrganization(api: OrganizationApi, userId: string, slug: string) {
  await organizationCall(api.createOrganization({ body: { name: slug, slug, userId } }))
  return { slug, role: "owner" }
}

export async function organizationRequest(
  db: Db, auth: OrganizationAuth, userId: string, workspaceId: string, input: OrganizationAction,
  verifiedUser?: { email: string; emailVerified: boolean; checkOwnership?: boolean },
) {
  let owner: { email: string | null; emailVerified: boolean | null }
  const needsOwnership = Boolean(verifiedUser?.checkOwnership)
  if (verifiedUser) {
    owner = verifiedUser
  } else {
    const [row] = await db.select({
      workspaceId: everyplaceWorkspaces.id,
      email: user.email,
      emailVerified: user.emailVerified,
    }).from(everyplaceWorkspaces)
      .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    if (!row) throw notFound()
    owner = row
  }
  if (!owner.email || !owner.emailVerified) {
    if (needsOwnership) await ownWorkspace(db, userId, workspaceId)
    throw new HTTPError({ status: 403, message: "Verify your email to use organizations." })
  }
  const email = owner.email.toLowerCase()
  const pending = pendingInvitations()
  const mine = eq(member.userId, userId)
  try {
    switch (input.action) {
      case "list": {
        const cliTokensQuery = () => db.select({ id: apikey.id, createdAt: apikey.createdAt }).from(apikey)
          .where(keysInWorkspace("cli", userId, workspaceId))
        let organizations, invitations, cliTokens
        if (needsOwnership) {
          let owned
          ;[owned, organizations, invitations, cliTokens] = await batchQueries(db, [
            () => ownWorkspaceQuery(db, userId, workspaceId),
            () => userOrganizationsQuery(db, userId),
            () => userInvitationsQuery(db, email, pending),
            cliTokensQuery,
          ] as const)
          if (!owned[0]) throw notFound()
        } else {
          ;[organizations, invitations, cliTokens] = await batchQueries(db, [
            () => userOrganizationsQuery(db, userId),
            () => userInvitationsQuery(db, email, pending),
            cliTokensQuery,
          ] as const)
        }
        return { organizations, invitations, cliTokens: cliTokens.map(token => ({ ...token, createdAt: token.createdAt.getTime() })) }
      }
      case "create":
        if (needsOwnership) await ownWorkspace(db, userId, workspaceId)
        return createOrganization(auth.api, userId, input.slug)
      case "accept":
        if (needsOwnership) await ownWorkspace(db, userId, workspaceId)
        await organizationCall(auth.api.acceptInvitation({ headers: await auth.headers(), body: { invitationId: input.invitationId } }))
        return { ok: true }
      case "cli-token": {
        if (needsOwnership) await ownWorkspace(db, userId, workspaceId)
        const { id, key } = await auth.api.createApiKey({ body: { configId: "cli", userId, name: "CLI", metadata: { workspaceId } } })
        return { id, token: key }
      }
      case "revoke-cli": {
        if (needsOwnership) {
          const [owned] = await batchQueries(db, [
            () => ownWorkspaceQuery(db, userId, workspaceId),
            () => db.delete(apikey).where(and(
              keysInWorkspace("cli", userId, workspaceId),
              eq(apikey.id, input.tokenId),
              exists(ownWorkspaceQuery(db, userId, workspaceId)),
            )),
          ] as const)
          if (!owned[0]) throw notFound()
          return { ok: true }
        }
        return await revoke(db, keysInWorkspace("cli", userId, workspaceId), input.tokenId)
      }
      case "update":
        if (needsOwnership) await ownWorkspace(db, userId, workspaceId)
        return await updateOrganizationSkills(db, userId, workspaceId, input)
    }

    const selfQuery = () => db.select({ id: member.id, orgId: member.organizationId, role: member.role }).from(member)
      .innerJoin(organization, eq(organization.id, member.organizationId)).where(and(mine, eq(organization.slug, input.slug)))
    let self: Awaited<ReturnType<typeof selfQuery>>[number] | undefined
    if (needsOwnership) {
      const [owned, rows] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        selfQuery,
      ] as const)
      if (!owned[0]) throw notFound()
      self = rows[0]
    } else {
      ;[self] = await selfQuery()
    }
    if (!self) throw unavailable()
    const { orgId } = self
    const inOrg = eq(member.organizationId, orgId)
    const invited = and(eq(invitation.organizationId, orgId), pending)
    const canManage = organizationRoles[self.role as OrganizationRole].authorize({ member: ["update"] }).success
    const canAssign = (role: string) => self.role === "owner" || (canManage && role === "member")
    switch (input.action) {
      case "members": {
        const membersQuery = () => db.select({ id: member.id, email: user.email, role: member.role }).from(member)
          .innerJoin(user, eq(user.id, member.userId)).where(inOrg).orderBy(user.email)
        if (!canManage) return { selfId: self.id, members: await membersQuery(), invitations: [], tokens: [] }
        const [members, invitations, agents] = await batchQueries(db, [
          membersQuery,
          () => db.select({ id: invitation.id, email: invitation.email, role: invitation.role })
            .from(invitation).where(invited),
          () => db.select({ id: apikey.id, name: apikey.name, metadata: apikey.metadata }).from(apikey).where(agentKeys(orgId)),
        ] as const)
        const tokens = agents.map(({ id, name, metadata }) => ({ id, name: name ?? "", itemIds: (JSON.parse(metadata ?? "{}") as { itemIds?: string[] }).itemIds ?? [] }))
        return { selfId: self.id, members, invitations, tokens }
      }
      case "invite":
        if (!canAssign(input.role)) throw forbidden()
        await organizationCall(auth.api.createInvitation({
          headers: await auth.headers(), body: { organizationId: orgId, email: input.email, role: input.role },
        }))
        break
      case "cancel": {
        const [target] = await db.select({ role: invitation.role }).from(invitation)
          .where(and(invited, eq(invitation.id, input.invitationId)))
        if (!target) throw unavailable()
        if (!canManage || !canAssign(target.role ?? "member")) throw forbidden()
        await organizationCall(auth.api.cancelInvitation({ headers: await auth.headers(), body: { invitationId: input.invitationId } }))
        break
      }
      case "role":
      case "remove": {
        const [target] = await db.select({ role: member.role }).from(member).where(and(inOrg, eq(member.id, input.memberId)))
        if (!target) throw unavailable()
        const headers = await auth.headers()
        if (input.action === "remove" && self.id === input.memberId) {
          await organizationCall(auth.api.leaveOrganization({ headers, body: { organizationId: orgId } }))
          break
        }
        if (!canAssign(target.role) || (input.action === "role" && !canAssign(input.role))) throw forbidden()
        if (input.action === "remove")
          await organizationCall(auth.api.removeMember({ headers, body: { organizationId: orgId, memberIdOrEmail: input.memberId } }))
        else
          await organizationCall(auth.api.updateMemberRole({ headers, body: { organizationId: orgId, memberId: input.memberId, role: input.role } }))
        break
      }
      case "agent-token": {
        if (!canManage) throw forbidden()
        const selected = await db.select({ id: items.id }).from(items)
          .where(and(eq(items.workspaceId, orgId), eq(items.kind, "skill"),
            // D1 takes at most 100 bound values, so the ids travel as one.
            sql`${items.id} IN (SELECT value FROM json_each(${JSON.stringify(input.itemIds)}))`))
        if (selected.length !== input.itemIds.length) throw unavailable()
        const { id, key } = await organizationCall(auth.api.createApiKey({
          body: { configId: "agent", organizationId: orgId, userId, name: input.name, metadata: { itemIds: input.itemIds } },
        }))
        return { id, token: key }
      }
      case "revoke-agent":
        if (!canManage) throw forbidden()
        return await revoke(db, agentKeys(orgId), input.tokenId)
      case "skills": return await organizationSkills(db, userId, orgId, email, canManage, input.input)
      case "install": return await installOrganizationSkill(db, workspaceId, self, input)
    }
    return { ok: true }
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "That name, membership or invitation is already in use." })
    throw error
  }
}
