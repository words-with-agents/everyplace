import type { Agent } from "whoacted"
import { and, asc, eq, exists, inArray, ne, sql } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { everyplaceItems as items, everyplaceMachines as machines, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { type Db, type Machine, cuaTargets, ownWorkspace, saveItem, updateMachine, updateWorkspace } from "./everyplace.ts"
import { agentActor, OWNER, withHistory, type Actor } from "./history.ts"
import { skillLibrary } from "./skill-library.ts"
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

// An agent that never saw the sheet cannot send it back, so leaving it out must not delete it.
// Everyplace finds the sheet by its exact name, so another casing would be saved as an ordinary file.
function keepSheet(files: Record<string, string>, current: Record<string, string> | null) {
  const miscased = Object.keys(files).find(path => path !== DESIGN_SHEET && path.toLowerCase() === DESIGN_SHEET)
  if (miscased) throw new HTTPError({ status: 400, message: `Name the design sheet ${DESIGN_SHEET}, in lowercase, not ${miscased}.` })
  return current?.[DESIGN_SHEET] === undefined ? files : { [DESIGN_SHEET]: current[DESIGN_SHEET], ...files }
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
      throw new HTTPError({ status: 403, message: "Nothing changed. Ask the profile owner to choose Read and publish under Agent access in Everyplace." })
    }
    const workspace = await ownWorkspace(db, userId, id)
    if (workspace.agentAccess !== "publish") throw new HTTPError({ status: 403, message: "Nothing changed. Ask the profile owner to choose Read and publish under Agent access in Everyplace." })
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
      const { source: _, ...script } = await loadSettings(id)
      return script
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
      const library = await proposalLibrary(id, agent)
      const files = keepSheet(proposal.files, (await library.proposalBase(proposal.itemId)).files)
      return library.run({ ...proposal, files, action: "propose" })
    },
    async publish(id: string, name: string, body: string, edit?: { itemId: string; version: number }, files?: Record<string, string>, agent?: Agent) {
      await requirePublishing(id)
      let source: string | undefined
      let current: Record<string, string> | null = null
      if (edit) {
        const [skill] = await db.select({ source: items.source, grantId: items.grantId, files: items.files }).from(items)
          .where(and(eq(items.workspaceId, id), eq(items.id, edit.itemId), eq(items.kind, "skill")))
        if (!skill) throw new HTTPError({ status: 404, message: "Skill unavailable." })
        if (skill.grantId) throw new HTTPError({ status: 403, message: "Use propose_skill to edit a shared skill." })
        source = skill.source
        current = skill.files
        // get_skill shows this skill without files, so an agent edits it without files.
        if (current?.[DESIGN_SHEET] !== undefined && Object.keys(current).length === 1) files ??= {}
      }
      if (files) {
        const library = await skillLibrary(db, userId, id, preloaded?.user, writer(agent))
        const { itemId } = await library.request({ action: "publish", name, body, files: keepSheet(files, current), ...edit })
        return { id: itemId, name, version: edit ? edit.version + 1 : 1 }
      }
      const input = v.parse(ItemBody, { kind: "skill", name, body, id: edit?.itemId, version: edit?.version })
      if (edit) input.source = source
      const saved = await saveItem(db, userId, id, input, writer(agent), true)
      return { id: saved.id, name: saved.name, version: saved.version }
    },
  }
}
