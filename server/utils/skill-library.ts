import { forReader, formatAuthor, type Action } from "whoacted"
import { skillActions, type SkillWriter } from "./skill-authorship.ts"
import { agentActor, OWNER, withHistory, type HistoryInput } from "./history.ts"
import { alias } from "drizzle-orm/sqlite-core"
import { and, desc, eq, exists, gt, isNotNull, isNull, or, sql, type SQLWrapper } from "drizzle-orm"
import { HTTPError } from "h3"
import { skillDigest } from "vite-hub/skills"
import { folderSkill, publicEntry, publicIndex, publicReleases } from "./skill-catalog.ts"
import { apikey, user, organization } from "../databases/default/auth.ts"
import { DESIGN_SHEET } from "../../shared/design-sheet.ts"
import type { SkillAction, SkillLibrary, SkillDetails, SkillFolder, SkillSummary, SkillUpdates } from "../../shared/skill-releases.ts"
import { everyplaceItems as items, skillGrants as grants, skillReleases as releases, skillActivity, skillLinks, publicSkills, skillProposals as proposals, everyplaceMachines, everyplaceWorkspaces } from "../databases/default/everyplace.ts"
import { type Db, batchQueries, newId, ownWorkspace, ownWorkspaceQuery, parseIfNoneMatch, setSkillTarget, isUniqueViolation } from "./everyplace.ts"
import { keysInWorkspace, type MachineKeys } from "./machine-keys.ts"
import { skillLinkToken } from "./skill-links.ts"
import { sha256 } from "./tokens.ts"

const missing = () => new HTTPError({ status: 404, message: "Skill or release unavailable." })
const notFound = () => new HTTPError({ status: 404, message: "No profile with that id." })
const stale = () => new HTTPError({ status: 409, message: "The skill changed. Read the latest version and review your changes." })
const forbidden = () => new HTTPError({ status: 403, message: "You do not have permission for this skill action." })

export const SHEET_PATH = `$."${DESIGN_SHEET}"`

/**
 * A design sheet repeats the design's other files for people. Agents read those files, so they get its name only,
 * and the sheet, often most of the folder, stays in the database.
 */
export function sheetColumns(files: SQLWrapper) {
  return {
    files: sql<Record<string, string> | null>`json_remove(${files}, ${SHEET_PATH})`.mapWith(items.files),
    sheet: sql<boolean>`json_type(${files}, ${SHEET_PATH}) is not null`.mapWith(Boolean),
  }
}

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
    .where(and(eq(items.workspaceId, workspaceId), eq(items.kind, "skill")))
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

/** What the skills page shows before its dialog opens: waiting invitations, and newer releases of skills that don't follow theirs. */
export async function skillUpdates(db: Db, userId: string, workspaceId: string, person: VerifiedSkillUser): Promise<SkillUpdates> {
  const source = alias(items, "source")
  const [owned, skills, invitations] = await batchQueries(db, [
    () => ownWorkspaceQuery(db, userId, workspaceId),
    () => db.select({ itemId: items.id, version: items.version, following: items.following, latest: source.version.as("latest") }).from(items)
      .innerJoin(grants, eq(grants.id, items.grantId)).innerJoin(source, eq(source.id, grants.itemId))
      .where(and(eq(items.workspaceId, workspaceId), eq(items.kind, "skill"), eq(items.following, false), gt(source.version, items.version)))
      .orderBy(items.name),
    () => db.select({ id: grants.id }).from(grants).innerJoin(source, eq(source.id, grants.itemId))
      .innerJoin(everyplaceWorkspaces, eq(everyplaceWorkspaces.id, source.workspaceId)).innerJoin(user, eq(user.id, everyplaceWorkspaces.userId))
      .where(and(eq(grants.email, person.email.toLowerCase()), isNull(grants.memberId),
        sql`not exists (select 1 from ${items} where ${items.grantId} = ${grants.id})`)),
  ] as const)
  if (!owned[0]) throw notFound()
  return { skills, invitations: person.emailVerified ? invitations.length : 0 }
}

export async function organizationSkills(db: Db, userId: string, workspaceId: string, email: string, canManage: boolean, input: SkillAction) {
  if (!["list", "show", "propose", "publish", "review", "rollback"].includes(input.action)) throw forbidden()
  if (!canManage && !["list", "show", "propose"].includes(input.action)) throw forbidden()
  return buildLibrary(db, userId, workspaceId, { email, emailVerified: true }, canManage ? "publish" : "propose").request(input)
}

function buildLibrary(db: Db, userId: string, workspaceId: string, person: { email: string; emailVerified: boolean }, localRole: "owner" | "publish" | "propose", writer?: SkillWriter, checkOwnership = false) {
  const personal = localRole === "owner"
  const email = person.email.toLowerCase()
  const historyActor = writer ? agentActor(writer.client, writer.agent) : OWNER
  const releaseAt = skillRelease.bind(null, db)
  const local = and(eq(items.workspaceId, workspaceId), eq(items.kind, "skill"))
  let ownershipPending = checkOwnership

  function actionHistory(input: SkillAction, itemId: string, recordAction: boolean): HistoryInput | null {
    if (!recordAction || !personal || input.action === "target") return null
    return {
      workspaceId,
      type: "skill.action",
      data: {
        action: input.action,
        ...("version" in input && typeof input.version === "number" && { version: input.version }),
      },
      subject: `item:${itemId}`,
      label: "name" in input ? input.name : undefined,
    }
  }

  function writeWithAction<Result>(write: () => Result, input: SkillAction, itemId: string, recordAction: boolean): Promise<Awaited<Result>> {
    const event = actionHistory(input, itemId, recordAction)
    return event ? withHistory(db, write, event, historyActor) : Promise.resolve(write())
  }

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

  interface ResolvedSkill {
    id: string
    name: string
    version: number
    digest: string | null
    grantId: string | null
    following: boolean
    source: string
    updatedAt: number
    body: string
    files: Record<string, string> | null
    /** Whether `files` leaves out a design sheet. */
    sheet: boolean
  }

  async function resolve(itemId: string, includeContent = false) {
    const original = alias(items, "original")
    const ownerSpace = alias(everyplaceWorkspaces, "owner_space")
    // Unquoted table name matches the inline SQL style in `publish` and keeps
    // grant-list SQL inspection scoped to `from "skill_grants"` queries.
    const grantTable = sql`skill_grants as g`
    const own = sheetColumns(items.files)
    const shared = sheetColumns(original.files)
    const query = () => db.select({
      id: items.id,
      name: items.name,
      version: items.version,
      digest: items.digest,
      grantId: items.grantId,
      following: items.following,
      source: items.source,
      updatedAt: items.updatedAt,
      body: (includeContent
        ? sql<string>`case when ${items.grantId} is null then ${items.body} else '' end`
        : sql<string>`case when ${items.digest} is null then ${items.body} else '' end`).as("body"),
      ...(includeContent && {
        files: sql<Record<string, string> | null>`case when ${items.grantId} is null then ${own.files} else null end`.mapWith(items.files).as("files"),
        sheet: own.sheet.as("sheet"),
      }),
      grantRole: sql<typeof grants.$inferSelect.role | null>`g.role`.as("grant_role"),
      memberId: sql<string | null>`g.member_id`.as("member_id"),
      origId: sql<string | null>`${original.id}`.as("orig_id"),
      origName: sql<string | null>`${original.name}`.as("orig_name"),
      origVersion: sql<number | null>`${original.version}`.mapWith(original.version).as("orig_version"),
      origDigest: sql<string | null>`${original.digest}`.as("orig_digest"),
      origGrantId: sql<string | null>`${original.grantId}`.as("orig_grant_id"),
      origFollowing: sql<boolean | null>`${original.following}`.mapWith(original.following).as("orig_following"),
      origSource: sql<string | null>`${original.source}`.as("orig_source"),
      origUpdatedAt: sql<number | null>`${original.updatedAt}`.mapWith(original.updatedAt).as("orig_updated_at"),
      origBody: (includeContent
        ? sql<string | null>`${original.body}`
        : sql<string | null>`case when ${original.id} is null then null when ${original.digest} is null then ${original.body} else '' end`).as("orig_body"),
      ...(includeContent && {
        origFiles: shared.files.as("orig_files"),
        origSheet: shared.sheet.as("orig_sheet"),
      }),
      ownerSpaceId: sql<string | null>`${ownerSpace.id}`.as("owner_space_id"),
      fromOwner: sql<string | null>`coalesce(${organization.slug}, ${user.email})`.as("from_owner"),
    }).from(items)
      .leftJoin(grantTable, eq(sql`g.id`, items.grantId))
      .leftJoin(original, eq(original.id, sql`g.item_id`))
      .leftJoin(ownerSpace, eq(ownerSpace.id, original.workspaceId))
      .leftJoin(user, eq(user.id, ownerSpace.userId))
      .leftJoin(organization, eq(organization.id, original.workspaceId))
      .where(and(local, eq(items.id, itemId)))

    let row: Awaited<ReturnType<typeof query>>[number] | undefined
    if (ownershipPending) {
      const [owned, rows] = await batchQueries(db, [
        () => ownWorkspaceQuery(db, userId, workspaceId),
        query,
      ] as const)
      if (!owned[0]) throw notFound()
      ownershipPending = false
      row = rows[0]
    } else {
      ;[row] = await query()
    }
    if (!row) throw missing()
    const item: ResolvedSkill = {
      id: row.id,
      name: row.name,
      version: row.version,
      digest: row.digest,
      grantId: row.grantId,
      following: row.following,
      source: row.source,
      updatedAt: row.updatedAt,
      body: row.body,
      files: "files" in row ? row.files ?? null : null,
      sheet: "sheet" in row && row.sheet === true,
    }
    if (!row.grantId) return { item, original: item, role: localRole, memberId: null }
    if (row.origId === null || row.origName === null || row.origVersion === null || row.origFollowing === null
      || row.origSource === null || row.origUpdatedAt === null || row.origBody === null
      || row.ownerSpaceId === null || row.grantRole === null) throw missing()
    const orig: ResolvedSkill = {
      id: row.origId,
      name: row.origName,
      version: row.origVersion,
      digest: row.origDigest,
      grantId: row.origGrantId,
      following: row.origFollowing,
      source: row.origSource,
      updatedAt: row.origUpdatedAt,
      body: row.origBody,
      files: "origFiles" in row ? row.origFiles ?? null : null,
      sheet: "origSheet" in row && row.origSheet === true,
    }
    return { item, original: orig, role: row.grantRole, memberId: row.memberId, from: row.fromOwner ?? "" }
  }

  type Access = Awaited<ReturnType<typeof resolve>>

  async function show(itemId: string, version?: number, privateSession = false, linkSecret?: string): Promise<SkillDetails> {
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
    const readLink = enqueue(access.role === "owner" && !!linkSecret, () => db.select({ id: skillLinks.id, version: skillLinks.version })
      .from(skillLinks).where(eq(skillLinks.itemId, item.id)), [])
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
    const [link] = readLink(results)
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
      ...(link && linkSecret && { link: { ...link, token: skillLinkToken(link.id, linkSecret) } }),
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
    const { original, role } = await resolve(itemId, true)
    if (role === "read") throw forbidden()
    return { itemId, version: original.version, name: original.name, body: original.body, files: original.files ?? {}, ...(original.sheet && { omitted: [DESIGN_SHEET] }) }
  }

  /** Refuses an edit this person cannot make, and returns the match that refuses it again inside the write. */
  function editableAt({ item, original, role }: Access, version: number) {
    if (role !== "owner" && role !== "publish") throw forbidden()
    if (original.version !== version) throw stale()
    return and(eq(items.id, original.id), eq(items.kind, "skill"), eq(items.version, version), item.grantId
      ? sql`exists (select 1 from skill_grants where id = ${item.grantId} and role = 'publish' and item_id = ${original.id})`
      : isNull(items.grantId))
  }

  async function publish(access: Access, version: number, folder: SkillFolder, action: "skill.updated" | "skill.restored" | { proposalId: string }, historyEvent?: HistoryInput | null) {
    const { original } = access
    const editable = editableAt(access, version)
    await validateEdit(original, folder)
    const authorship = typeof action === "string" ? record(action, original.id) : record("skill.approved", action.proposalId)
    const published = await publication(folder, authorship)
    const update = () => db.update(items).set({ ...published, source: "", version: version + 1 })
      .where(editable)
      .returning({ version: items.version, digest: items.digest })
    const [updated] = historyEvent ? await withHistory(db, update, historyEvent, historyActor) : await update()
    if (!updated) throw stale()
    return updated
  }

  /** Publishes an earlier release again. The database copies it, so its text and files never travel. */
  async function restore(access: Access, version: number, from: number, historyEvent: HistoryInput | null) {
    const { original } = access
    const release = and(eq(releases.itemId, original.id), eq(releases.version, from))
    const [found] = await db.select({ name: releases.name, digest: releases.digest }).from(releases).where(release)
    if (!found) throw missing()
    // These need the checks that publishing a folder makes.
    if (!found.digest || !original.digest || found.name !== original.name)
      return publish(access, version, await releaseAt(original.id, from), "skill.restored", historyEvent)
    const editable = editableAt(access, version)
    const authorship = record("skill.restored", original.id)
    const update = () => db.update(items).set({
      name: sql`${releases.name}`, body: sql`${releases.body}`, files: sql`${releases.files}`, digest: sql`${releases.digest}`,
      publisher: email, authorship, updatedAt: authorship.at, source: "", version: version + 1,
    }).from(releases).where(and(release, editable))
      .returning({ version: items.version, digest: items.digest })
    const [updated] = historyEvent ? await withHistory(db, update, historyEvent, historyActor) : await update()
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

  async function run(input: SkillAction, recordAction = false) {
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
      const [saved] = await writeWithAction(() => db.insert(items).select(db.select({
        id: sql<string>`${itemId}`.as("id"), workspaceId: sql<string>`${workspaceId}`.as("workspace_id"),
        kind: items.kind, grantId: grants.id, name: items.name, version: items.version, body: items.body,
        files: items.files, digest: items.digest, updatedAt: sql<number>`${Date.now()}`.as("updated_at"),
        optIn: sql<boolean>`1`.as("opt_in"),
      }).from(grants).innerJoin(items, eq(items.id, grants.itemId))
        .where(and(match, eq(items.version, input.version)))).returning({ id: items.id }), input, itemId, recordAction)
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
      const published = await publication(entry.release, record("skill.installed", itemId))
      await writeWithAction(() => db.insert(items).values({
        id: itemId, workspaceId, kind: "skill", optIn: true,
        source: "public:" + input.name + "@" + input.version, ...published,
      }), input, itemId, recordAction)
      return { ok: true, itemId }
    }
    if (input.action === "publish") {
      const itemId = "itemId" in input ? input.itemId : newId("it_")
      if (!("itemId" in input)) await ensureOwned()
      let result: { version: number; digest: string | null } | undefined
      if ("itemId" in input) {
        result = await publish(await resolve(input.itemId), input.version, input, "skill.updated", actionHistory(input, itemId, recordAction))
      } else {
        const published = await publication(input, record("skill.created", itemId))
        ;[result] = await writeWithAction(
          () => db.insert(items).values({ id: itemId, kind: "skill", workspaceId, ...published })
            .returning({ version: items.version, digest: items.digest }),
          input,
          itemId,
          recordAction,
        )
      }
      return { ok: true, itemId, ...(!personal && result) }
    }
    if (!("itemId" in input) || !input.itemId) {
      await ensureOwned()
      throw forbidden()
    }
    if (input.action === "target") {
      const { machineId, itemId, agent, enabled } = input
      await setSkillTarget(db, userId, workspaceId, machineId, { itemId, agent, enabled }, OWNER, "skill")
      ownershipPending = false
      return { ok: true, itemId }
    }
    const access = await resolve(input.itemId)
    const { item, original, role } = access
    switch (input.action) {
      case "share":
        if (!person.emailVerified || input.email === email) throw forbidden()
        await manage(access)
        await writeWithAction(
          () => db.insert(grants).values({ id: newId("gr_"), email: input.email, role: input.role, itemId: item.id })
            .onConflictDoUpdate({ target: [grants.itemId, grants.email], set: { role: input.role } }),
          input,
          item.id,
          recordAction,
        )
        break
      case "revoke":
        if (role !== "owner") throw forbidden()
        await writeWithAction(
          () => db.delete(grants).where(and(eq(grants.id, input.grantId), eq(grants.itemId, item.id))),
          input,
          item.id,
          recordAction,
        )
        break
      case "update": {
        const grantId = item.grantId
        if (!grantId || (input.following && access.memberId != null)) throw forbidden()
        if (input.following && input.version !== original.version) throw stale()
        const release = and(eq(releases.itemId, original.id), eq(releases.version, input.version))
        const [updated] = await writeWithAction(
          () => db.update(items).set({
            name: sql`${releases.name}`, version: input.version, body: sql`${releases.body}`, files: sql`${releases.files}`,
            digest: sql`${releases.digest}`, following: input.following, updatedAt: Date.now(),
          }).from(releases)
            .where(and(release, eq(items.id, item.id), eq(items.grantId, grantId),
              input.following ? sql`exists (select 1 from ${items} where id = ${original.id} and version = ${input.version})` : undefined))
            .returning({ id: items.id }),
          input,
          item.id,
          recordAction,
        )
        if (!updated) {
          const [exists] = await db.select({ version: releases.version }).from(releases).where(release)
          throw exists ? stale() : missing()
        }
        break
      }
      case "propose": {
        if (role === "read") throw forbidden()
        if (input.version !== original.version) throw stale()
        await validateEdit(original, input)
        folderSkill(input)
        const authorship = record("skill.proposed", newId("pr_"))
        await writeWithAction(
          () => db.insert(proposals).values({ id: authorship.subject, authorship, itemId: original.id, version: input.version, grantId: item.grantId,
            name: input.name, body: input.body, files: input.files, author: email, createdAt: authorship.at }),
          input,
          item.id,
          recordAction,
        )
        break
      }
      case "review": {
        if (role !== "owner" && role !== "publish") throw forbidden()
        const match = and(eq(proposals.itemId, original.id), eq(proposals.id, input.proposalId))
        if (input.approve) {
          const [proposal] = await db.select().from(proposals).where(match)
          if (!proposal) throw missing()
          await publish(access, proposal.version, proposal, { proposalId: proposal.id })
        }
        const removed = await writeWithAction(() => db.delete(proposals).where(match).returning({ id: proposals.id }), input, item.id, recordAction)
        if (!input.approve && !removed[0]) throw missing()
        break
      }
      case "rollback":
        await restore(access, input.version, input.restore, actionHistory(input, item.id, recordAction))
        break
      case "create-link": {
        if (role !== "owner" || !person.emailVerified) throw forbidden()
        if (input.version !== original.version) throw stale()
        await manage(access)
        const [created] = await writeWithAction(
          () => db.insert(skillLinks).values({ itemId: item.id, id: crypto.randomUUID(), version: input.version })
            .onConflictDoNothing({ target: skillLinks.itemId }).returning({ id: skillLinks.id }),
          input, item.id, recordAction,
        )
        if (!created) {
          const [existing] = await db.select({ version: skillLinks.version }).from(skillLinks).where(eq(skillLinks.itemId, item.id))
          if (existing?.version !== input.version) throw stale()
        }
        break
      }
      case "revoke-link":
        if (role !== "owner") throw forbidden()
        await writeWithAction(
          () => db.delete(skillLinks).where(and(eq(skillLinks.itemId, item.id), eq(skillLinks.id, input.linkId))),
          input, item.id, recordAction,
        )
        break
      case "visibility": {
        if (role !== "owner") throw forbidden()
        if (!input.public) {
          await writeWithAction(() => db.delete(publicSkills).where(eq(publicSkills.itemId, item.id)), input, item.id, recordAction)
          break
        }
        if (!person.emailVerified) throw forbidden()
        await manage(access)
        const entry = await publicEntry(await releaseAt(item.id, input.version))
        await writeWithAction(
          () => db.insert(publicSkills).values({ itemId: item.id, ...entry })
            .onConflictDoUpdate({ target: publicSkills.itemId, set: entry }),
          input,
          item.id,
          recordAction,
        )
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
      return await run(input, true)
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
