import type { Agent } from "whoacted"
import { and, asc, eq, exists, inArray, isNull, ne, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { HTTPError } from "h3"
import * as v from "valibot"
import { skillDigest } from "vite-hub/skills"
import { user } from "../databases/default/auth.ts"
import { everyplaceItems as items, everyplaceMachines as machines, everyplaceWorkspaces as spaces, skillGrants as grants, skillProposals as proposals } from "../databases/default/everyplace.ts"
import { type Db, type Machine, batchQueries, cuaTargets, isUniqueViolation, newId, ownWorkspace, saveItem, updateMachine, updateWorkspace } from "./everyplace.ts"
import { agentActor, OWNER, withHistory, type Actor } from "./history.ts"
import { skillActions } from "./skill-authorship.ts"
import { folderSkill } from "./skill-catalog.ts"
import { skillLibrary } from "./skill-library.ts"
import { sha256 } from "./tokens.ts"
import type { SkillFolder } from "../../shared/skill-releases.ts"
import { searchSkills } from "../../shared/skill-search.ts"
import { DESIGN_SHEET } from "../../shared/design-sheet.ts"
import { AGENT_SETTINGS } from "../../shared/item-rules.ts"
import { type SettingChange, setSetting } from "../../shared/agent-settings.ts"
import { ItemBody } from "./everyplace-schemas.ts"

type Access = typeof spaces.$inferSelect.agentAccess
type PreloadedAgent = {
  workspaces?: readonly { id: string; access: Access }[]
  user?: { email: string; emailVerified: boolean }
}

export async function setAgentAccess(db: Db, userId: string, id: string, access: Access, by: Actor = OWNER) {
  const [updated] = await withHistory(db, () => db.update(spaces).set({ agentAccess: access })
    .where(and(eq(spaces.id, id), eq(spaces.userId, userId)))
    .returning({ access: spaces.agentAccess }), { workspaceId: id, type: "access.agents.changed", data: { access } }, by)
  if (!updated) throw new HTTPError({ status: 404, message: "No profile with that id." })
  return updated
}

/** The signed-in user's workspaces with their agent access, for the consent page. */
export function listAgentAccess(db: Db, userId: string) {
  return db.select({ id: spaces.id, name: spaces.name, access: spaces.agentAccess })
    .from(spaces).where(eq(spaces.userId, userId)).orderBy(asc(spaces.createdAt), asc(spaces.name))
}

// A design sheet repeats the design's other files for people. Agents read those files, so they get its name only.
function withoutSheet<T extends { files: Record<string, string> | null }>(item: T) {
  const { [DESIGN_SHEET]: sheet, ...files } = item.files ?? {}
  return { ...item, files, ...(sheet !== undefined && { omitted: [DESIGN_SHEET] }) }
}

// The other files can be large, so an edit reads the sheet alone.
const sheetOf = (files: unknown) => sql<string | null>`json_extract(${files}, ${`$."${DESIGN_SHEET}"`})`

// An agent that never saw the sheet cannot send it back, so leaving it out must not delete it.
// Everyplace finds the sheet by its exact name, so another casing would be saved as an ordinary file.
function keepSheet(files: Record<string, string>, sheet: string | null) {
  const miscased = Object.keys(files).find(path => path !== DESIGN_SHEET && path.toLowerCase() === DESIGN_SHEET)
  if (miscased) throw new HTTPError({ status: 400, message: `Name the design sheet ${DESIGN_SHEET}, in lowercase, not ${miscased}.` })
  return sheet === null ? files : { [DESIGN_SHEET]: sheet, ...files }
}

const publishAccessMessage = "Nothing changed. Ask the profile owner to choose Read and publish under Agent access in Everyplace."
const skillActionForbidden = () => new HTTPError({ status: 403, message: "You do not have permission for this skill action." })
const skillMissing = () => new HTTPError({ status: 404, message: "Skill or release unavailable." })
const skillStale = () => new HTTPError({ status: 409, message: "The skill changed. Read the latest version and review your changes." })

async function validateSkillEdit(original: { name: string; digest: string | null; source: string }, folder: SkillFolder) {
  if (folder.name !== original.name) throw new HTTPError({ status: 409, message: "Publish a new skill to use a different name." })
  if (!original.digest && original.source.startsWith("file:skillrc-local")) {
    const expected = original.source.split(":")[2]
    const paths = Object.keys(folder.files).sort()
    if (!paths.length || (expected && await sha256(JSON.stringify(paths)) !== expected))
      throw new HTTPError({ status: 409, message: "Publish the complete local folder from the CLI first." })
  }
}

export function agentLibrary(db: Db, userId: string, client?: string, preloaded?: PreloadedAgent) {
  const writer = (agent: Agent = {}) => ({ agent, client })
  const by = agentActor(client)
  const visible = and(eq(spaces.userId, userId), ne(spaces.agentAccess, "off"))
  const summary = { id: items.id, kind: items.kind, name: items.name, version: items.version }
  const inSpace = (id: string) => and(visible, eq(spaces.id, id))
  async function requirePublishing(id: string) {
    if (preloaded?.workspaces) {
      const space = preloaded.workspaces.find(w => w.id === id)
      if (space?.access === "publish") return
      if (!space) await ownWorkspace(db, userId, id)
      throw new HTTPError({ status: 403, message: publishAccessMessage })
    }
    const workspace = await ownWorkspace(db, userId, id)
    if (workspace.agentAccess !== "publish") throw new HTTPError({ status: 403, message: publishAccessMessage })
  }
  const spaceAccessQuery = (id: string) =>
    db.select({ access: spaces.agentAccess }).from(spaces).where(and(eq(spaces.id, id), eq(spaces.userId, userId)))
  const userEmailQuery = () =>
    db.select({ email: user.email, emailVerified: user.emailVerified }).from(user).where(eq(user.id, userId))
  function assertPublishAccess(row: { access: Access } | undefined) {
    if (!row) throw new HTTPError({ status: 404, message: "No profile with that id." })
    if (row.access !== "publish") throw new HTTPError({ status: 403, message: publishAccessMessage })
  }
  function resolveProposalQuery(id: string, itemId: string) {
    const original = alias(items, "original")
    const ownerSpace = alias(spaces, "owner_space")
    // Keep grant-list SQL inspection scoped to `from "skill_grants"` queries.
    const grantTable = sql`skill_grants as g`
    return db.select({
      id: items.id,
      name: items.name,
      version: items.version,
      digest: items.digest,
      grantId: items.grantId,
      source: items.source,
      sheet: sql<string | null>`case when ${items.grantId} is null then ${sheetOf(items.files)} end`.as("sheet"),
      grantRole: sql<typeof grants.$inferSelect.role | null>`g.role`.as("grant_role"),
      origId: sql<string | null>`${original.id}`.as("orig_id"),
      origName: sql<string | null>`${original.name}`.as("orig_name"),
      origVersion: sql<number | null>`${original.version}`.mapWith(original.version).as("orig_version"),
      origDigest: sql<string | null>`${original.digest}`.as("orig_digest"),
      origSource: sql<string | null>`${original.source}`.as("orig_source"),
      origSheet: sheetOf(original.files).as("orig_sheet"),
      ownerSpaceId: sql<string | null>`${ownerSpace.id}`.as("owner_space_id"),
    }).from(items)
      .leftJoin(grantTable, eq(sql`g.id`, items.grantId))
      .leftJoin(original, eq(original.id, sql`g.item_id`))
      .leftJoin(ownerSpace, eq(ownerSpace.id, original.workspaceId))
      .where(and(eq(items.workspaceId, id), eq(items.kind, "skill"), eq(items.id, itemId)))
  }
  async function proposalLibrary(id: string, agent?: Agent) {
    await requirePublishing(id)
    return skillLibrary(db, userId, id, preloaded?.user, writer(agent))
  }
  async function loadSettings(id: string) {
    await requirePublishing(id)
    const [script] = await db.select({ id: items.id, name: items.name, version: items.version, body: items.body, source: items.source }).from(items)
      .where(and(eq(items.workspaceId, id), eq(items.kind, "script"), eq(items.name, AGENT_SETTINGS)))
    if (!script) throw new HTTPError({ status: 404, message: `This profile has no ${AGENT_SETTINGS}. The owner creates it under Scripts in Everyplace.` })
    return script
  }
  return {
    workspaces: (options: boolean | { usage?: boolean; cua?: boolean } = false) => {
      const includeUsage = typeof options === "boolean" ? options : Boolean(options.usage)
      const includeCua = typeof options === "boolean" ? options : Boolean(options.cua)
      return db.select({
        id: spaces.id, name: spaces.name, access: spaces.agentAccess,
        ...includeUsage && { usage: spaces.agentUsageAccess },
        ...includeCua && { cua: exists(db.select({ id: machines.id }).from(machines).where(cuaTargets(spaces.id))) },
      }).from(spaces).where(visible)
    },
    async searchContent(id: string, query: string) {
      const filter = and(inSpace(id), inArray(items.kind, ["skill", "instruction"]))
      // Fetch through the closing --- and its line ending, leaving long instructions in the database.
      const body = sql<string>`case when ${items.kind} = 'skill' then substr(${items.body}, 1, instr(${items.body}, char(10) || '---') + 5) else '' end`
      const rows = await db.select({ ...summary, body }).from(items).innerJoin(spaces, eq(spaces.id, items.workspaceId)).where(filter).orderBy(items.name)
      return { items: searchSkills(rows, query), names: new Set(rows.map(item => item.name)) }
    },
    async list(id: string, kind: "content" | "connections", query?: string) {
      if (kind === "content" && query?.trim()) return (await this.searchContent(id, query)).items
      const filter = and(inSpace(id), kind === "connections" ? eq(items.kind, "connection") : inArray(items.kind, ["skill", "instruction"]))
      return db.select(summary).from(items).innerJoin(spaces, eq(spaces.id, items.workspaceId)).where(filter).orderBy(items.name)
    },
    async read(id: string, itemId: string) {
      const [item] = await db.select({ ...summary, body: items.body, files: items.files }).from(items)
        .innerJoin(spaces, eq(spaces.id, items.workspaceId))
        .where(and(inSpace(id), eq(items.id, itemId), inArray(items.kind, ["skill", "instruction"])))
      return item && withoutSheet(item)
    },
    async setLogo(id: string, logo: string | null) {
      await requirePublishing(id)
      return updateWorkspace(db, userId, id, { logo }, by)
    },
    async editComputer(id: string, machineId: string, edit: Pick<Machine, "icon"> | { cua: NonNullable<Machine["cua"]> | null }) {
      await requirePublishing(id)
      return updateMachine(db, userId, id, machineId, edit, true, by)
    },
    async computers(id: string) {
      const rows = await db.select({
        id: machines.id, name: machines.name, cua: machines.cua, skillsOnly: machines.skillsOnly, lastSeen: machines.lastSeen, setup: machines.setup, primaryMachineId: spaces.primaryMachineId,
      }).from(machines).innerJoin(spaces, eq(spaces.id, machines.workspaceId))
        .where(inSpace(id)).orderBy(asc(machines.createdAt))
      const now = Date.now()
      // Same two-minute window as the Computers page.
      return rows.map(({ primaryMachineId, lastSeen, cua, ...machine }) => ({
        ...machine, ...(cua && !machine.skillsOnly && { cua }), online: now - lastSeen < 120_000, lastSeen: new Date(lastSeen).toISOString(), primary: machine.id === primaryMachineId,
      }))
    },
    /** The settings script, the only script an agent reads. Other scripts can hold anything. */
    async settings(id: string) {
      if (preloaded?.workspaces) {
        const { source: _, ...script } = await loadSettings(id)
        return script
      }
      const [[row]] = await batchQueries(db, [
        () => db.select({
          access: spaces.agentAccess,
          id: items.id,
          name: items.name,
          version: items.version,
          body: items.body,
        }).from(spaces)
          .leftJoin(items, and(eq(items.workspaceId, spaces.id), eq(items.kind, "script"), eq(items.name, AGENT_SETTINGS)))
          .where(and(eq(spaces.id, id), eq(spaces.userId, userId))),
      ] as const)
      assertPublishAccess(row)
      if (row?.id === null || row?.name === null || row?.version === null || row?.body === null || !row)
        throw new HTTPError({ status: 404, message: `This profile has no ${AGENT_SETTINGS}. The owner creates it under Scripts in Everyplace.` })
      return { id: row.id, name: row.name, version: row.version, body: row.body }
    },
    /** Replaces the text of an instruction, or of the settings script. The saved name stays. */
    async editText(id: string, kind: "instruction" | "script", edit: { itemId: string; version: number; body: string }) {
      await requirePublishing(id)
      const [item] = await db.select({ name: items.name, source: items.source }).from(items)
        .where(and(eq(items.workspaceId, id), eq(items.id, edit.itemId), eq(items.kind, kind), kind === "script" ? eq(items.name, AGENT_SETTINGS) : undefined))
      if (!item) throw new HTTPError({ status: 404, message: kind === "script" ? "Settings unavailable. Read get_agent_settings for the current itemId." : "Instruction unavailable. Use search_skills to find its current itemId." })
      const input = v.parse(ItemBody, { kind, name: item.name, body: edit.body, source: item.source, id: edit.itemId, version: edit.version })
      const saved = await saveItem(db, userId, id, input, undefined, true, by)
      return { id: saved.id, name: saved.name, version: saved.version }
    },
    /** Change one preference or the shared history minimum without changing enrollment. */
    async setSetting(id: string, change: SettingChange) {
      const script = await loadSettings(id)
      const next = setSetting(script.body, change)
      if ("refused" in next) throw new HTTPError({ status: 400, message: "Nothing changed. " + next.refused })
      if ("days" in change && next.text === script.body) return { id: script.id, name: script.name, version: script.version, ...change, from: next.from }
      const input = v.parse(ItemBody, { kind: "script", name: script.name, body: next.text, source: script.source, id: script.id, version: script.version })
      const saved = await saveItem(db, userId, id, input, undefined, true, by)
      return { id: saved.id, name: saved.name, version: saved.version, ...change, from: next.from }
    },
    proposalBase: async (id: string, itemId: string) => withoutSheet(await (await proposalLibrary(id)).proposalBase(itemId)),
    async propose(id: string, { agent, ...proposal }: SkillFolder & { itemId: string; version: number; agent?: Agent }) {
      let row: Awaited<ReturnType<typeof resolveProposalQuery>>[number] | undefined
      let resolvedUser = preloaded?.user
      if (preloaded?.workspaces) {
        await requirePublishing(id)
        if (resolvedUser) {
          ;[[row]] = await batchQueries(db, [() => resolveProposalQuery(id, proposal.itemId)] as const)
        } else {
          const [[found], [person]] = await batchQueries(db, [
            () => resolveProposalQuery(id, proposal.itemId),
            userEmailQuery,
          ] as const)
          row = found
          if (person && person.email !== null && person.emailVerified !== null) resolvedUser = person
        }
      } else if (resolvedUser) {
        const [[space], [found]] = await batchQueries(db, [
          () => spaceAccessQuery(id),
          () => resolveProposalQuery(id, proposal.itemId),
        ] as const)
        assertPublishAccess(space)
        row = found
      } else {
        const [[space], [found], [person]] = await batchQueries(db, [
          () => spaceAccessQuery(id),
          () => resolveProposalQuery(id, proposal.itemId),
          userEmailQuery,
        ] as const)
        assertPublishAccess(space)
        row = found
        if (person && person.email !== null && person.emailVerified !== null) resolvedUser = person
      }
      if (!resolvedUser) throw skillActionForbidden()
      if (!row) throw skillMissing()
      let orig: { id: string; name: string; version: number; digest: string | null; source: string; sheet: string | null }
      if (!row.grantId) {
        orig = { id: row.id, name: row.name, version: row.version, digest: row.digest, source: row.source, sheet: row.sheet }
      } else {
        if (row.origId === null || row.origName === null || row.origVersion === null
          || row.origSource === null || row.ownerSpaceId === null || row.grantRole === null) throw skillMissing()
        if (row.grantRole === "read") throw skillActionForbidden()
        orig = { id: row.origId, name: row.origName, version: row.origVersion, digest: row.origDigest, source: row.origSource, sheet: row.origSheet }
      }
      const files = keepSheet(proposal.files, orig.sheet)
      if (proposal.version !== orig.version) throw skillStale()
      const folder = { name: proposal.name, body: proposal.body, files }
      await validateSkillEdit(orig, folder)
      folderSkill(folder)
      const authorship = skillActions["skill.proposed"]({ ...writer(agent), principal: { id: userId }, subject: newId("pr_") })
      await db.insert(proposals).values({
        id: authorship.subject, authorship, itemId: orig.id, version: proposal.version, grantId: row.grantId,
        name: proposal.name, body: proposal.body, files, author: resolvedUser.email.toLowerCase(), createdAt: authorship.at,
      })
      return { ok: true, itemId: row.id }
    },
    async publish(id: string, name: string, body: string, edit?: { itemId: string; version: number }, files?: Record<string, string>, agent?: Agent) {
      let source: string | undefined
      let sheet: string | null = null
      let skillRow: { name: string; version: number; digest: string | null; source: string; grantId: string | null; sheet: string | null; paths: number } | undefined
      let resolvedUser = preloaded?.user
      if (edit) {
        const skillQuery = () => db.select({
          name: items.name, version: items.version, digest: items.digest,
          source: items.source, grantId: items.grantId, sheet: sheetOf(items.files).as("sheet"),
          paths: sql<number>`(select count(*) from json_each(${items.files}))`.mapWith(Number).as("paths"),
        }).from(items)
          .where(and(eq(items.workspaceId, id), eq(items.id, edit.itemId), eq(items.kind, "skill")))
        if (preloaded?.workspaces) {
          await requirePublishing(id)
          if (resolvedUser) {
            ;[[skillRow]] = await batchQueries(db, [skillQuery] as const)
          } else {
            const [[found], [person]] = await batchQueries(db, [skillQuery, userEmailQuery] as const)
            skillRow = found
            if (person && person.email !== null && person.emailVerified !== null) resolvedUser = person
          }
        } else if (resolvedUser) {
          const [[space], [found]] = await batchQueries(db, [() => spaceAccessQuery(id), skillQuery] as const)
          assertPublishAccess(space)
          skillRow = found
        } else {
          const [[space], [found], [person]] = await batchQueries(db, [() => spaceAccessQuery(id), skillQuery, userEmailQuery] as const)
          assertPublishAccess(space)
          skillRow = found
          if (person && person.email !== null && person.emailVerified !== null) resolvedUser = person
        }
        if (!skillRow) throw new HTTPError({ status: 404, message: "Skill unavailable." })
        if (skillRow.grantId) throw new HTTPError({ status: 403, message: "Use propose_skill to edit a shared skill." })
        source = skillRow.source
        sheet = skillRow.sheet
        // get_skill shows this skill without files, so an agent edits it without files.
        if (sheet !== null && skillRow.paths === 1) files ??= {}
      } else {
        await requirePublishing(id)
      }
      if (files) {
        const nextFiles = keepSheet(files, sheet)
        if (edit && skillRow) {
          if (!resolvedUser) throw skillActionForbidden()
          if (skillRow.version !== edit.version) throw skillStale()
          const folder = { name, body, files: nextFiles }
          await validateSkillEdit(skillRow, folder)
          const authorship = skillActions["skill.updated"]({ ...writer(agent), principal: { id: userId }, subject: edit.itemId })
          const digest = await skillDigest(folderSkill(folder))
          const published = { name, files: nextFiles, body, digest, publisher: resolvedUser.email.toLowerCase(), authorship, updatedAt: authorship.at }
          try {
            const [updated] = await withHistory(
              db,
              () => db.update(items).set({ ...published, source: "", version: edit.version + 1 })
                .where(and(eq(items.id, edit.itemId), eq(items.workspaceId, id), eq(items.kind, "skill"), eq(items.version, edit.version), isNull(items.grantId)))
                .returning({ version: items.version, digest: items.digest }),
              {
                workspaceId: id,
                type: "skill.action",
                data: { action: "publish", version: edit.version },
                subject: `item:${edit.itemId}`,
                label: name,
              },
              agentActor(client, agent),
            )
            if (!updated) throw skillStale()
          } catch (error) {
            if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "This skill name or invitation is already in use." })
            throw error
          }
          return { id: edit.itemId, name, version: edit.version + 1 }
        }
        const library = await skillLibrary(db, userId, id, preloaded?.user, writer(agent))
        const { itemId } = await library.request({ action: "publish", name, body, files: nextFiles, ...edit })
        return { id: itemId, name, version: edit ? edit.version + 1 : 1 }
      }
      const input = v.parse(ItemBody, { kind: "skill", name, body, id: edit?.itemId, version: edit?.version })
      if (edit) input.source = source
      const saved = await saveItem(db, userId, id, input, writer(agent), true)
      return { id: saved.id, name: saved.name, version: saved.version }
    },
  }
}
