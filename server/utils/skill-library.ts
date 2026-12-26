import { forReader, formatAuthor, type Action } from "whoacted"
import { skillActions, type SkillWriter } from "./skill-authorship.ts"
import { agentActor, OWNER, recordHistory } from "./history.ts"
import { alias } from "drizzle-orm/sqlite-core"
import { and, desc, eq, exists, isNotNull, isNull, or, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import { skillDigest } from "vite-hub/skills"
import { folderSkill, publicEntry, publicIndex, publicReleases } from "./skill-catalog.ts"
import { apikey, user, organization } from "../databases/default/auth.ts"
import type { SkillAction, SkillLibrary, SkillDetails, SkillFolder, SkillSummary } from "../../shared/skill-releases.ts"
import { everyplaceItems as items, skillGrants as grants, skillReleases as releases, skillActivity, publicSkills, skillProposals as proposals, everyplaceMachines, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { type Db, batchQueries, newId, ownWorkspace, ownWorkspaceQuery, parseIfNoneMatch, setSkillTarget, isUniqueViolation } from "./everyplace.ts"
import { keysInWorkspace, type MachineKeys } from "./machine-keys.ts"
import { sha256 } from "./tokens.ts"

const missing = () => new HTTPError({ status: 404, message: "Skill or release unavailable." })
const notFound = () => new HTTPError({ status: 404, message: "No profile with that id." })
const stale = () => new HTTPError({ status: 409, message: "The skill changed. Read the latest version and review your changes." })
const forbidden = () => new HTTPError({ status: 403, message: "You do not have permission for this skill action." })

export type VerifiedSkillUser = { email: string; emailVerified: boolean; checkOwnership?: boolean }

export function releasePayloadColumns(ifNoneMatch?: string | null) {
  const { wildcard, digests } = parseIfNoneMatch(ifNoneMatch)
  const matched = wildcard
    ? sql`1`
    : digests.length === 1
      ? sql`${releases.digest} is ${digests[0]}`
      : digests.length > 1
        ? sql`coalesce(${releases.digest} in (select value from json_each(${JSON.stringify(digests)})), 0)`
        : null
  return matched
    ? {
        body: sql<string>`case when ${matched} then '' else ${releases.body} end`.as("body"),
        files: sql<Record<string, string> | null>`case when ${matched} then null else ${releases.files} end`.mapWith(releases.files).as("files"),
      }
    : { body: releases.body, files: releases.files }
}

function skillReleaseQuery(db: Db, itemId: string, version: number, ifNoneMatch?: string | null) {
  return db.select({
    itemId: releases.itemId, version: releases.version, name: releases.name,
    ...releasePayloadColumns(ifNoneMatch),
    digest: releases.digest, createdAt: releases.createdAt,
  }).from(releases).where(and(eq(releases.itemId, itemId), eq(releases.version, version)))
}

export async function skillRelease(db: Db, itemId: string, version: number, ifNoneMatch?: string | null) {
  const [release] = await skillReleaseQuery(db, itemId, version, ifNoneMatch)
  if (!release) throw missing()
  return { ...release, files: release.files ?? {} }
}

export async function skillLibrary(db: Db, userId: string, workspaceId: string, verifiedUser?: VerifiedSkillUser, writer?: SkillWriter) {
  if (verifiedUser) return buildLibrary(db, userId, workspaceId, verifiedUser, "owner", writer, Boolean(verifiedUser.checkOwnership))
  const [row] = await db.select({
    workspaceId: everyplaceWorkspaces.id,
    email: user.email,
    emailVerified: user.emailVerified,
  }).from(everyplaceWorkspaces)
    .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw notFound()
  if (row.email === null || row.emailVerified === null) throw forbidden()
  return buildLibrary(db, userId, workspaceId, { email: row.email, emailVerified: row.emailVerified }, "owner", writer)
}

/** The newest recorded skill changes in a profile. */
export async function skillLog(db: Db, userId: string, workspaceId: string) {
  const latest = db.select({ id: skillActivity.id, name: items.name })
    .from(skillActivity)
    .innerJoin(items, eq(items.id, skillActivity.itemId))
    .where(eq(items.workspaceId, workspaceId))
    .orderBy(desc(skillActivity.id))
    .limit(200)
    .as("latest")
  const [owned, rows] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ id: latest.id, name: latest.name, version: skillActivity.version, event: skillActivity.event })
      .from(latest)
      .innerJoin(skillActivity, eq(skillActivity.id, latest.id))
      .orderBy(desc(latest.id)),
  ] as const)
  if (!owned[0]) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return {
    events: rows.map(({ event, ...row }) => ({ ...row, action: event.action, at: event.at, agent: event.agent?.harness ?? event.client ?? null })),
  }
}

export async function organizationSkills(db: Db, userId: string, workspaceId: string, email: string, canManage: boolean, input: SkillAction) {
  if (!["list", "show", "propose", "publish", "review", "rollback"].includes(input.action)) throw forbidden()
  if (!canManage && !["list", "show", "propose"].includes(input.action)) throw forbidden()
  return buildLibrary(db, userId, workspaceId, { email, emailVerified: true }, canManage ? "publish" : "propose").request(input)
}

function buildLibrary(db: Db, userId: string, workspaceId: string, person: { email: string; emailVerified: boolean }, localRole: "owner" | "publish" | "propose", writer?: SkillWriter, checkOwnership = false) {
  const personal = localRole === "owner"
  const email = person.email.toLowerCase()
  const releaseAt = skillRelease.bind(null, db)
  const local = and(eq(items.workspaceId, workspaceId), eq(items.kind, "skill"))
  let ownershipPending = checkOwnership

  async function ensureOwned() {
    if (!ownershipPending) return
    await ownWorkspace(db, userId, workspaceId)
    ownershipPending = false
  }

  function record(action: keyof typeof skillActions, subject: string) {
    return skillActions[action]({ ...writer, principal: { id: userId }, subject })
  }

  async function publication({ name, files, body }: SkillFolder, authorship: Action) {
    const digest = await skillDigest(folderSkill({ name, files, body }))
    return { name, files, body, digest, publisher: email, authorship, updatedAt: authorship.at }
  }

  async function resolve(itemId: string) {
    let item: typeof items.$inferSelect | undefined
    if (ownershipPending) {
      const [owned, rows] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => db.select().from(items).where(and(local, eq(items.id, itemId))),
      ] as const)
      if (!owned[0]) throw notFound()
      ownershipPending = false
      item = rows[0]
    } else {
      ;[item] = await db.select().from(items).where(and(local, eq(items.id, itemId)))
    }
    if (!item) throw missing()
    if (!item.grantId) return { item, original: item, role: localRole, memberId: null }
    const [shared] = await db.select({ original: items, role: grants.role, memberId: grants.memberId,
      from: sql<string>`coalesce(${organization.slug}, ${user.email})` }).from(grants)
      .innerJoin(items, eq(items.id, grants.itemId))
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, items.workspaceId))
      .leftJoin(user, eq(user.id, everyplaceWorkspaces.userId))
      .leftJoin(organization, eq(organization.id, items.workspaceId)).where(eq(grants.id, item.grantId))
    if (!shared) throw missing()
    return { item, ...shared }
  }

  type Access = Awaited<ReturnType<typeof resolve>>

  async function show(itemId: string, version?: number, privateSession = false): Promise<SkillDetails> {
    const access = await resolve(itemId)
    const { original, item } = access
    const visible = !personal || access.role === "owner"
    const batch: (() => unknown)[] = []
    function enqueue<T>(enabled: boolean, query: () => PromiseLike<T>, fallback: T) {
      const index = enabled ? batch.push(query) - 1 : -1
      return (results: unknown[]) => index >= 0 ? results[index] as T : fallback
    }
    const readVersions = enqueue(true, () => db.select({ version: releases.version, createdAt: releases.createdAt, digest: releases.digest,
      ...(visible && { publisher: releases.publisher }) })
      .from(releases).where(eq(releases.itemId, original.id)).orderBy(desc(releases.version)), [])
    const readPublic = enqueue(true, () => db.select({ version: publicSkills.version }).from(publicSkills)
      .where(eq(publicSkills.itemId, original.id)), [])
    const readRelease = enqueue(Boolean(original.digest), () => skillReleaseQuery(db, original.id, version ?? item.version), [])
    const readGrants = enqueue(access.role === "owner", () => db.select({ id: grants.id, email: grants.email, role: grants.role,
      accepted: sql<boolean>`exists (select 1 from ${items} where ${items.grantId} = ${grants.id})`.mapWith(Boolean) }).from(grants)
      .where(eq(grants.itemId, original.id)), [])
    const readProposals = enqueue(access.role === "owner" || access.role === "publish",
      () => db.select().from(proposals).where(eq(proposals.itemId, original.id)), [])
    const readEvents = enqueue(Boolean(visible && original.digest), () => db.select({ version: skillActivity.version, event: skillActivity.event })
      .from(skillActivity).where(eq(skillActivity.itemId, original.id)).orderBy(skillActivity.id), [])

    const results = await batchQueries(db, batch)
    const versions = readVersions(results)
    const [publicRow] = readPublic(results)
    const foundRelease = readRelease(results)[0]
    const release = original.digest
      ? foundRelease ? { ...foundRelease, files: foundRelease.files ?? {} } : (() => { throw missing() })()
      : { version: item.version, name: item.name, body: item.body, files: {}, digest: "", createdAt: item.updatedAt }
    const recipients = readGrants(results)
    const pending = readProposals(results)
    const events = readEvents(results)
    const overview: SkillSummary = {
      itemId: item.id, name: item.name, version: item.version, latest: original.version,
      following: item.following, role: access.role, public: Boolean(publicRow), publicVersion: publicRow?.version,
    }
    const authors = new Map<number, Action>()
    for (const { version, event } of events) {
      if (event.action === "skill.proposed") continue
      // Sharing an existing revision only supplies attribution for legacy skills.
      if (event.action === "skill.published" && authors.has(version)) continue
      authors.set(version, event)
    }
    const history = versions.map(row => {
      const event = authors.get(row.version)
      if (!event || !row.publisher) return row
      const { agent, client } = forReader(event, privateSession ? userId : undefined)
      return { ...row, byline: formatAuthor(row.publisher, agent?.harness ?? client), agent }
    })
    const requests = pending.map(({ authorship, ...proposal }) => ({
      ...proposal, byline: formatAuthor(proposal.author, authorship?.agent?.harness ?? authorship?.client),
    }))
    return { ...overview, release, history, grants: recipients, proposals: requests,
      ...("from" in access && { from: access.from, grantId: item.grantId ?? undefined, organizationInstall: access.memberId !== null }) }
  }

  async function validateEdit(original: Access["original"], folder: SkillFolder) {
    if (folder.name !== original.name) throw new HTTPError({ status: 409, message: "Publish a new skill to use a different name." })
    if (!original.digest && original.source.startsWith("file:skillrc-local")) {
      const expected = original.source.split(":")[2]
      const paths = Object.keys(folder.files).sort()
      if (!paths.length || (expected && await sha256(JSON.stringify(paths)) !== expected))
        throw new HTTPError({ status: 409, message: "Publish the complete local folder from the CLI first." })
    }
  }

  async function proposalBase(itemId: string) {
    const { original, role } = await resolve(itemId)
    if (role === "read") throw forbidden()
    return { itemId, version: original.version, name: original.name, body: original.body, files: original.files ?? {} }
  }

  async function publish(access: Access, version: number, folder: SkillFolder, action: "skill.updated" | "skill.restored" | { proposalId: string }) {
    const { item, original, role } = access
    if (role !== "owner" && role !== "publish") throw forbidden()
    if (original.version !== version) throw stale()
    await validateEdit(original, folder)
    const permission = item.grantId
      ? sql`exists (select 1 from skill_grants where id = ${item.grantId} and role = 'publish' and item_id = ${original.id})`
      : isNull(items.grantId)
    const authorship = typeof action === "string" ? record(action, original.id) : record("skill.approved", action.proposalId)
    const [updated] = await db.update(items).set({ ...await publication(folder, authorship), source: "", version: version + 1 })
      .where(and(eq(items.id, original.id), eq(items.kind, "skill"), eq(items.version, version), permission)).returning({ version: items.version, digest: items.digest })
    if (!updated) throw stale()
    return updated
  }

  async function list(): Promise<SkillLibrary> {
    const source = alias(items, "source")
    const skillsQuery = () => db.select({
      itemId: items.id, name: items.name, version: items.version, following: items.following,
      ...(!personal && { digest: items.digest }),
      upstream: source.version.as("upstream"), role: grants.role, visible: publicSkills.version.as("visible"),
    }).from(items)
      .leftJoin(grants, eq(grants.id, items.grantId)).leftJoin(source, eq(source.id, grants.itemId))
      .leftJoin(publicSkills, eq(publicSkills.itemId, sql`coalesce(${source.id}, ${items.id})`))
      .where(local).orderBy(items.name)
    const machinesQuery = () => db.select({ id: everyplaceMachines.id, name: everyplaceMachines.name }).from(everyplaceMachines)
      .where(eq(everyplaceMachines.workspaceId, workspaceId))
    // A skill token outlives its skill, as the key has no foreign key, so it lists only while the skill is there.
    const tokenItem = sql<string | null>`json_extract(${apikey.metadata}, '$.itemId')`
    // D1 keys a batch row by column name, so the skill's id needs a name of its own next to the key's.
    const tokensQuery = () => db.select({ id: apikey.id, itemId: sql<string | null>`${items.id}`.as("item_id"), createdAt: apikey.createdAt }).from(apikey)
      .leftJoin(items, and(local, eq(items.id, tokenItem)))
      .where(and(keysInWorkspace("skill", userId, workspaceId), or(isNull(tokenItem), isNotNull(items.id))))
    let rows, machines, tokens
    let invitations: SkillLibrary["invitations"] = []
    if (personal && person.emailVerified) {
      const invitationsQuery = () => db.select({
        id: grants.id, name: source.name, role: grants.role, from: user.email, version: source.version,
      }).from(grants).innerJoin(source, eq(source.id, grants.itemId))
        .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, source.workspaceId))
        .innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
        .where(and(eq(grants.email, email), isNull(grants.memberId),
          sql`not exists (select 1 from ${items} where ${items.grantId} = ${grants.id})`))
      if (ownershipPending) {
        let owned
        ;[owned, rows, invitations, machines, tokens] = await batchQueries(db, [
          () => ownWorkspaceQuery(db, userId, workspaceId),
          skillsQuery,
          invitationsQuery,
          machinesQuery,
          tokensQuery,
        ] as const)
        if (!owned[0]) throw notFound()
        ownershipPending = false
      } else {
        ;[rows, invitations, machines, tokens] = await batchQueries(db, [
          skillsQuery,
          invitationsQuery,
          machinesQuery,
          tokensQuery,
        ] as const)
      }
    } else if (ownershipPending) {
      let owned
      ;[owned, rows, machines, tokens] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        skillsQuery,
        machinesQuery,
        tokensQuery,
      ] as const)
      if (!owned[0]) throw notFound()
      ownershipPending = false
    } else {
      ;[rows, machines, tokens] = await batchQueries(db, [skillsQuery, machinesQuery, tokensQuery] as const)
    }
    return { invitations, machines, tokens: tokens.map(token => ({ ...token, createdAt: token.createdAt.getTime() })), skills: rows.map(({ upstream, visible, role, ...row }) => ({
      ...row, role: role ?? localRole, latest: upstream ?? row.version, public: Boolean(visible), publicVersion: visible ?? undefined,
    })) }
  }

  async function manage(access: Access) {
    const { original, role } = access
    if (role !== "owner") throw forbidden()
    if (original.digest) return
    const folder = { ...original, files: {} }
    await validateEdit(original, folder)
    const [saved] = await db.update(items).set(await publication(folder, record("skill.published", original.id)))
      .where(and(local, eq(items.id, original.id), eq(items.version, original.version), isNull(items.digest)))
      .returning({ id: items.id })
    if (!saved) throw stale()
  }

  function invitation(id: string) {
    if (!person.emailVerified) throw forbidden()
    return and(eq(grants.id, id), eq(grants.email, email), isNull(grants.memberId))
  }

  async function run(input: SkillAction) {
    if (input.action === "accept") {
      if (!person.emailVerified) {
        await ensureOwned()
        throw forbidden()
      }
      const match = invitation(input.invitationId)
      let grant: { id: string } | undefined
      if (ownershipPending) {
        const [owned, found] = await batchQueries(db, [
          () => ownWorkspaceQuery(db, userId, workspaceId),
          () => db.select({ id: grants.id }).from(grants).where(match),
        ] as const)
        if (!owned[0]) throw notFound()
        ownershipPending = false
        grant = found[0]
      } else {
        ;[grant] = await db.select({ id: grants.id }).from(grants).where(match)
      }
      if (!grant) throw missing()
      const itemId = newId("it_")
      const [saved] = await db.insert(items).select(db.select({
        id: sql<string>`${itemId}`.as("id"), workspaceId: sql<string>`${workspaceId}`.as("workspace_id"),
        kind: items.kind, grantId: grants.id, name: items.name, version: items.version, body: items.body,
        files: items.files, digest: items.digest, updatedAt: sql<number>`${Date.now()}`.as("updated_at"),
        optIn: sql<boolean>`1`.as("opt_in"),
      }).from(grants).innerJoin(items, eq(items.id, grants.itemId))
        .where(and(match, eq(items.version, input.version)))).returning({ id: items.id })
      if (!saved) throw stale()
      return { ok: true, itemId }
    }
    if (input.action === "install") {
      let entries: Awaited<ReturnType<typeof publicReleases>>
      if (ownershipPending) {
        const [owned, found] = await batchQueries(db, [
          () => ownWorkspaceQuery(db, userId, workspaceId),
          () => publicReleases(db, input.name),
        ] as const)
        if (!owned[0]) throw notFound()
        ownershipPending = false
        entries = found
      } else {
        entries = await publicReleases(db, input.name)
      }
      const [entry] = entries
      if (!entry || entry.release.version !== input.version) throw missing()
      const itemId = newId("it_")
      await db.insert(items).values({ id: itemId, workspaceId, kind: "skill", optIn: true,
        source: "public:" + input.name + "@" + input.version, ...await publication(entry.release, record("skill.installed", itemId)) })
      return { ok: true, itemId }
    }
    if (input.action === "publish") {
      const itemId = "itemId" in input ? input.itemId : newId("it_")
      if (!("itemId" in input)) await ensureOwned()
      const result = "itemId" in input
        ? await publish(await resolve(input.itemId), input.version, input, "skill.updated")
        : (await db.insert(items).values({ id: itemId, kind: "skill", workspaceId, ...await publication(input, record("skill.created", itemId)) })
            .returning({ version: items.version, digest: items.digest }))[0]
      return { ok: true, itemId, ...(!personal && result) }
    }
    if (!("itemId" in input) || !input.itemId) {
      await ensureOwned()
      throw forbidden()
    }
    const access = await resolve(input.itemId)
    const { item, original, role } = access
    switch (input.action) {
      case "share":
        if (!person.emailVerified || input.email === email) throw forbidden()
        await manage(access)
        await db.insert(grants).values({ id: newId("gr_"), email: input.email, role: input.role, itemId: item.id })
          .onConflictDoUpdate({ target: [grants.itemId, grants.email], set: { role: input.role } })
        break
      case "revoke":
        if (role !== "owner") throw forbidden()
        await db.delete(grants).where(and(eq(grants.id, input.grantId), eq(grants.itemId, item.id)))
        break
      case "update": {
        if (!item.grantId || (input.following && access.memberId != null)) throw forbidden()
        if (input.following && input.version !== original.version) throw stale()
        const { name, version, body, files, digest } = await releaseAt(original.id, input.version)
        const [updated] = await db.update(items).set({ name, version, body, files, digest, following: input.following, updatedAt: Date.now() })
          .where(and(eq(items.id, item.id), eq(items.grantId, item.grantId),
            input.following ? sql`exists (select 1 from ${items} where id = ${original.id} and version = ${version})` : undefined))
          .returning({ id: items.id })
        if (!updated) throw stale()
        break
      }
      case "propose": {
        if (role === "read") throw forbidden()
        if (input.version !== original.version) throw stale()
        await validateEdit(original, input)
        folderSkill(input)
        const authorship = record("skill.proposed", newId("pr_"))
        await db.insert(proposals).values({ id: authorship.subject, authorship, itemId: original.id, version: input.version, grantId: item.grantId,
          name: input.name, body: input.body, files: input.files, author: email, createdAt: authorship.at })
        break
      }
      case "review": {
        if (role !== "owner" && role !== "publish") throw forbidden()
        const match = and(eq(proposals.itemId, original.id), eq(proposals.id, input.proposalId))
        const [proposal] = await db.select().from(proposals).where(match)
        if (!proposal) throw missing()
        if (input.approve) await publish(access, proposal.version, proposal, { proposalId: proposal.id })
        await db.delete(proposals).where(match)
        break
      }
      case "rollback":
        await publish(access, input.version, await releaseAt(original.id, input.restore), "skill.restored")
        break
      case "visibility": {
        if (role !== "owner") throw forbidden()
        if (!input.public) {
          await db.delete(publicSkills).where(eq(publicSkills.itemId, item.id))
          break
        }
        if (!person.emailVerified) throw forbidden()
        await manage(access)
        const entry = await publicEntry(await releaseAt(item.id, input.version))
        await db.insert(publicSkills).values({ itemId: item.id, ...entry })
          .onConflictDoUpdate({ target: publicSkills.itemId, set: entry })
        break
      }
      case "target": {
        const { machineId, itemId, agent, enabled } = input
        await setSkillTarget(db, userId, workspaceId, machineId, { itemId, agent, enabled })
        break
      }
      default: throw forbidden()
    }
    return { ok: true, itemId: item.id }
  }

  function request(input: Extract<SkillAction, { action: "publish" }>): ReturnType<typeof run>
  function request(input: SkillAction): ReturnType<typeof requestAction>
  function request(input: SkillAction) {
    return requestAction(input)
  }

  async function requestAction(input: SkillAction) {
    try {
      if (input.action === "list") return list()
      if (input.action === "show") return show(input.itemId, input.version)
      if (input.action === "decline") {
        if (!person.emailVerified) {
          await ensureOwned()
          throw forbidden()
        }
        const match = and(eq(grants.id, input.invitationId),
          or(invitation(input.invitationId), and(isNotNull(grants.memberId), eq(grants.email, workspaceId))),
          sql`not exists (select 1 from ${items} where grant_id = ${input.invitationId} and workspace_id != ${workspaceId})`)
        let removed: { id: string } | undefined
        if (ownershipPending) {
          const [owned, deleted] = await batchQueries(db, [
            () => ownWorkspaceQuery(db, userId, workspaceId),
            () => db.delete(grants).where(and(match, exists(ownWorkspaceQuery(db, userId, workspaceId)))).returning({ id: grants.id }),
          ] as const)
          if (!owned[0]) throw notFound()
          ownershipPending = false
          removed = deleted[0]
        } else {
          ;[removed] = await db.delete(grants).where(match).returning({ id: grants.id })
        }
        if (!removed) throw missing()
        return { ok: true }
      }
      if (input.action === "preview") {
        if (!person.emailVerified) {
          await ensureOwned()
          throw forbidden()
        }
        const previewQuery = () => db.select({
          name: items.name, version: items.version, body: items.body, files: items.files, digest: items.digest, createdAt: items.updatedAt,
        }).from(grants).innerJoin(items, eq(items.id, grants.itemId)).where(invitation(input.invitationId))
        let preview: Awaited<ReturnType<typeof previewQuery>>[number] | undefined
        if (ownershipPending) {
          const [owned, rows] = await batchQueries(db, [
            () => ownWorkspaceQuery(db, userId, workspaceId),
            previewQuery,
          ] as const)
          if (!owned[0]) throw notFound()
          ownershipPending = false
          preview = rows[0]
        } else {
          ;[preview] = await previewQuery()
        }
        if (!preview) throw missing()
        return preview
      }
      if (input.action === "browse") {
        await ensureOwned()
        return { skills: (await publicIndex(db)).map(({ name, version, description, digest }) => ({ name, version, description, digest })) }
      }
      const result = await run(input)
      // A person's own library only: a shared library's workspace id is not a workspace.
      if (personal && input.action !== "target") {
        await recordHistory(db, { workspaceId, type: "skill.action", data: { action: input.action, ..."version" in input && typeof input.version === "number" && { version: input.version } },
          subject: `item:${result.itemId}`, label: "name" in input ? input.name : undefined }, writer ? agentActor(writer.client, writer.agent) : OWNER)
      }
      return result
    } catch (error) {
      if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "This skill name or invitation is already in use." })
      throw error
    }
  }

  return { run, show, list, request, resolve, manage, releaseAt, proposalBase }
}

export async function skillRequest(db: Db, userId: string, workspaceId: string, input: SkillAction, verifiedUser?: VerifiedSkillUser) {
  return (await skillLibrary(db, userId, workspaceId, verifiedUser)).request(input)
}

/** Issues or revokes a personal skill token: an API key the profile owner owns, for one skill or the whole profile. */
export async function skillTokenRequest(
  db: Db, keys: MachineKeys, userId: string, workspaceId: string, input: Extract<SkillAction, { action: "token" | "revoke-token" }>,
  verifiedUser?: VerifiedSkillUser,
) {
  if (input.action === "revoke-token") {
    if (verifiedUser?.checkOwnership) {
      const [owned] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        () => db.delete(apikey).where(and(
          keysInWorkspace("skill", userId, workspaceId),
          eq(apikey.id, input.tokenId),
          exists(ownWorkspaceQuery(db, userId, workspaceId)),
        )),
      ] as const)
      if (!owned[0]) throw notFound()
      return { ok: true }
    }
    await skillLibrary(db, userId, workspaceId, verifiedUser)
    await db.delete(apikey).where(and(keysInWorkspace("skill", userId, workspaceId), eq(apikey.id, input.tokenId)))
    return { ok: true }
  }
  const library = await skillLibrary(db, userId, workspaceId, verifiedUser)
  if (input.itemId) {
    const access = await library.resolve(input.itemId)
    if (!access.item.digest) await library.manage(access)
  } else if (verifiedUser?.checkOwnership) {
    await ownWorkspace(db, userId, workspaceId)
  }
  const { id, key } = await keys.createApiKey({ body: { configId: "skill", userId, metadata: { workspaceId, itemId: input.itemId ?? null } } })
  return { id, token: key }
}
