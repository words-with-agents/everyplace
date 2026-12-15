import { Buffer } from "node:buffer"
import { deviceRules } from "../../shared/model-settings.ts"
import { and, asc, eq, exists, gt, inArray, isNull, sql } from "drizzle-orm"
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"
import type { InferOutput } from "valibot"
import type { AgentFiles, BundlePeer, MachineBody, ModelEdit, MachineTarget, TargetDefault, SyncBody, TailscaleBody, WorkspaceSettings } from "./everyplace-schemas.ts"
import { HTTPError } from "h3"
import { agentIds, skillAgents, type SkillAgent } from "../../shared/agents.ts"
import { readPreference, readPreferenceComputer, readPreferenceName, verifiedReads } from "../../shared/read-preference.ts"
import type { ReadPreferenceSelection } from "../../shared/read-preference.ts"
import { canUseTeleproxy } from "./access.ts"
import { computerJobs, connectionInventory, everyplaceItems, everyplaceMachines, everyplacePairings, everyplaceWorkspaces, skillExclusions } from "../databases/default/everyplace.ts"

// Works on D1 and local SQLite alike: no interactive transactions, so every check-and-write is one
// conditional statement (`WHERE version = ?`, `WHERE used_at IS NULL`).
export type Db = SQLiteAsyncDatabase<"async" | "sync", unknown>

export type ItemKind = "skill" | "connection" | "script" | "instruction"
export interface Item {
  id: string
  kind: ItemKind
  files?: Record<string, string>
  managed?: boolean
  shared?: boolean
  targetDefaults?: Partial<Record<SkillAgent, boolean>>
  optIn?: boolean
  name: string
  body: string
  source: string
  version: number
  updatedAt: number
}
export interface Machine {
  id: string
  name: string
  icon: typeof everyplaceMachines.$inferSelect.icon
  lastSeen: number
  revision: number
  skillsOnly: boolean
  skillFiles: boolean
  skillTargets: boolean
  connectionTargets: boolean
  overrides: Pick<typeof skillExclusions.$inferSelect, "itemId" | "agent">[]
  exclusions: Pick<typeof skillExclusions.$inferSelect, "itemId" | "agent">[]
  conflict: boolean
  diskFree: number | null
  memoryFree: number | null
  setup: typeof everyplaceMachines.$inferSelect.setup
  doctor: typeof everyplaceMachines.$inferSelect.doctor
  jobs: string[]
  sharesJobs: boolean
  modelReport: typeof everyplaceMachines.$inferSelect.modelReport
  agentFiles: AgentFiles | null
  tailscale: { checkedAt: number | null; peers: InferOutput<typeof TailscaleBody>["peers"] } | null
}
export type WorkspaceUpdate = Pick<typeof everyplaceWorkspaces.$inferSelect,
  "id" | "name" | "importProfile" | "revision" | "agentAccess" | "agentUsageAccess" | "primaryMachineId" | "modelRules"
> & {
  items: Item[] | null
  machines: Machine[]
}

export interface ItemInput {
  id?: string
  kind: ItemKind
  name: string
  body: string
  source?: string
  profile?: string
  version?: number
  machineId?: string
}
export type DeviceReport = InferOutput<typeof SyncBody>

export const PAIRING_TTL_MS = 10 * 60 * 1000
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

const notFound = () => new HTTPError({ status: 404, message: "No workspace with that id." })

export function newId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return prefix + Array.from(bytes, (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 20)
}

export async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** Upper-cases and drops dashes and spaces, so `abcd-efgh` and `ABCDEFGH` claim the same code. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "")
}

export const isUniqueViolation = (error: unknown) => /UNIQUE constraint failed/i.test(String(error instanceof Error ? error.cause ?? error : error))

export function listWorkspaces(db: Db, userId: string, includeLogos = false) {
  return db
    .select({ id: everyplaceWorkspaces.id, name: everyplaceWorkspaces.name, ...(includeLogos && {
      logo: everyplaceWorkspaces.logo,
      personal: sql<boolean>`${everyplaceWorkspaces.importProfile} = 'Personal'`.mapWith(Boolean),
    }) })
    .from(everyplaceWorkspaces)
    .where(eq(everyplaceWorkspaces.userId, userId))
    .orderBy(asc(everyplaceWorkspaces.createdAt), asc(everyplaceWorkspaces.name))
}

export async function initializeWorkspaces(db: Db, userId: string) {
  const found = await listWorkspaces(db, userId, true)
  if (found.length) return found
  await db.insert(everyplaceWorkspaces)
    .values({ id: newId("ws_"), userId, name: "Personal", importProfile: "Personal", createdAt: Date.now() })
    .onConflictDoNothing()
  return listWorkspaces(db, userId, true)
}

export async function createWorkspace(db: Db, userId: string, name: string) {
  const row = { id: newId("ws_"), userId, name, createdAt: Date.now() }
  try {
    const [created] = await db.insert(everyplaceWorkspaces).values({ ...row, importProfile: name })
      .onConflictDoNothing({ target: [everyplaceWorkspaces.userId, everyplaceWorkspaces.importProfile] })
      .returning({ id: everyplaceWorkspaces.id })
    if (!created) await db.insert(everyplaceWorkspaces).values({ ...row, importProfile: row.id })
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "You already have a workspace with that name." })
    throw error
  }
  return { id: row.id, name: row.name }
}

export async function updateWorkspace(db: Db, userId: string, workspaceId: string, settings: Pick<InferOutput<typeof WorkspaceSettings>, "logo"> & { name?: string }) {
  try {
    const [updated] = await db.update(everyplaceWorkspaces)
      .set(settings)
      .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
      .returning({ id: everyplaceWorkspaces.id })
    if (!updated) throw notFound()
    return updated
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "You already have a workspace with that name." })
    throw error
  }
}

/** Every read and write goes through this, so another user's workspace id is a 404, never a 403. */
export async function ownWorkspace(db: Db, userId: string, workspaceId: string) {
  const [row] = await db
    .select()
    .from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
  if (!row) throw notFound()
  return row
}

function itemRows(db: Db, workspaceId: string, skillsOnly = false) {
  return db.select()
    .from(everyplaceItems)
    .where(and(eq(everyplaceItems.workspaceId, workspaceId), skillsOnly ? eq(everyplaceItems.kind, "skill") : undefined))
    .orderBy(asc(everyplaceItems.kind), asc(everyplaceItems.name))
}

async function workspaceItems(db: Db, workspaceId: string, unchanged: boolean) {
  if (unchanged) {
    const rows = await db.select({ id: everyplaceItems.id, kind: everyplaceItems.kind, optIn: everyplaceItems.optIn, targetDefaults: everyplaceItems.targetDefaults })
      .from(everyplaceItems).where(eq(everyplaceItems.workspaceId, workspaceId))
    return { rows, items: null }
  }
  const rows = await itemRows(db, workspaceId)
  return { rows, items: rows.map(row => ({ ...toItem(row), ...(row.targetDefaults && { targetDefaults: row.targetDefaults }) })) }
}

const targetColumns = { itemId: skillExclusions.itemId, agent: skillExclusions.agent, enabled: skillExclusions.enabled, automatic: skillExclusions.automatic }
type Target = Pick<typeof skillExclusions.$inferSelect, keyof typeof targetColumns>

function excludedAgents(item: Pick<typeof everyplaceItems.$inferSelect, "id" | "kind" | "optIn" | "targetDefaults">, targets: Map<string, Target[]>) {
  const choices = targets.get(item.id) ?? []
  if (item.kind === "instruction") return choices.map(t => t.agent)
  if (item.kind === "script") return []
  return skillAgents.map(a => a.id).filter(agent =>
    !(choices.find(t => !t.automatic && t.agent === agent)?.enabled ?? item.targetDefaults?.[agent] ?? !item.optIn),
  ).sort()
}

export async function setTargetDefault(db: Db, userId: string, workspaceId: string, input: InferOutput<typeof TargetDefault>) {
  await ownWorkspace(db, userId, workspaceId)
  const { itemIds, agent, enabled } = input
  const match = and(eq(everyplaceItems.workspaceId, workspaceId), sql`${everyplaceItems.id} IN (SELECT value FROM json_each(${JSON.stringify(itemIds)}))`,
    inArray(everyplaceItems.kind, ["skill", "connection"]))
  const changed = await db.update(everyplaceItems).set({
    targetDefaults: sql`json_set(coalesce(target_defaults, '{}'), ${"$." + agent}, json(${JSON.stringify(enabled)}))`,
  }).where(and(match, sql`(SELECT count(*) FROM loadout_items WHERE ${match}) = ${itemIds.length}`)).returning({ id: everyplaceItems.id })
  if (!changed.length) throw notFound()
  const { revision } = await ownWorkspace(db, userId, workspaceId)
  return { revision }
}

export async function setSkillTarget(db: Db, userId: string, workspaceId: string, machineId: string, target: InferOutput<typeof MachineTarget>) {
  await ownWorkspace(db, userId, workspaceId)
  const { itemId, agent, enabled } = target
  // Skills and connections reach only the agents with a skills folder; instructions reach them all.
  const kinds = skillAgents.some(a => a.id === agent) ? ["skill", "connection", "instruction"] as const : ["instruction"] as const
  const [machine] = await db.select({ kind: everyplaceItems.kind, skillsOnly: everyplaceMachines.skillsOnly, skillTargets: everyplaceMachines.skillTargets, connectionTargets: everyplaceMachines.connectionTargets, agentFiles: everyplaceMachines.agentFiles, skillFiles: everyplaceMachines.skillFiles, files: everyplaceItems.files }).from(everyplaceMachines)
    .innerJoin(everyplaceItems, eq(everyplaceItems.workspaceId, everyplaceMachines.workspaceId))
    .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, machineId),
      inArray(everyplaceItems.kind, kinds), eq(everyplaceItems.id, itemId)))
  if (!machine) throw new HTTPError({ status: 404, message: "No matching item and computer for this agent." })
  if (machine.skillsOnly && machine.kind !== "skill") throw new HTTPError({ status: 409, message: "This computer syncs skills only." })
  // A computer that reports its agents' files honours instructions turned off for an agent.
  const supported = machine.kind === "skill" ? machine.skillTargets : machine.kind === "connection" ? machine.connectionTargets : !!machine.agentFiles
  if (!supported || (enabled && !machine.skillFiles && machine.files && Object.keys(machine.files).length)) throw new HTTPError({ status: 409, message: "Update the CLI on this computer first." })
  if (enabled === null && machine.kind === "instruction") throw new HTTPError({ status: 400, message: "Choose an instruction setting." })
  if (enabled === null || (machine.kind === "instruction" && enabled)) {
    await db.delete(skillExclusions).where(and(eq(skillExclusions.machineId, machineId),
      eq(skillExclusions.itemId, itemId), eq(skillExclusions.agent, agent)))
  } else {
    await db.insert(skillExclusions).values({ machineId, itemId, agent, enabled }).onConflictDoUpdate({
      target: [skillExclusions.machineId, skillExclusions.itemId, skillExclusions.agent],
      set: { automatic: false, enabled },
    })
  }
  const { revision } = await ownWorkspace(db, userId, workspaceId)
  return { revision }
}

export function getWorkspace(db: Db, userId: string, workspaceId: string): Promise<WorkspaceUpdate & { items: Item[] }>
export function getWorkspace(db: Db, userId: string, workspaceId: string, since: string | null): Promise<WorkspaceUpdate>
export async function getWorkspace(db: Db, userId: string, workspaceId: string, since?: string | null) {
  const workspace = await ownWorkspace(db, userId, workspaceId)
  const [{ rows, items }, machines, exclusions] = await Promise.all([
    workspaceItems(db, workspaceId, since === String(workspace.revision)),
    db.select({ machine: everyplaceMachines, jobsAt: computerJobs.reportedAt }).from(everyplaceMachines)
      .leftJoin(computerJobs, eq(computerJobs.machineId, everyplaceMachines.id))
      .where(eq(everyplaceMachines.workspaceId, workspaceId)).orderBy(asc(everyplaceMachines.createdAt)),
    db.select({ ...targetColumns, machineId: skillExclusions.machineId }).from(skillExclusions)
      .innerJoin(everyplaceMachines, eq(everyplaceMachines.id, skillExclusions.machineId))
      .where(eq(everyplaceMachines.workspaceId, workspaceId)),
  ])
  return {
    id: workspace.id,
    name: workspace.name,
    importProfile: workspace.importProfile,
    revision: workspace.revision,
    agentAccess: workspace.agentAccess,
    agentUsageAccess: workspace.agentUsageAccess,
    primaryMachineId: workspace.primaryMachineId,
    modelRules: workspace.modelRules?.filter(rule => !rule.machineId || machines.some(m => m.machine.id === rule.machineId)) ?? null,
    items,
    machines: machines.map(({ machine: m, jobsAt }): Machine => {
      const choices = exclusions.filter(e => e.machineId === m.id)
      const byItem = Map.groupBy(choices, e => e.itemId)
      return {
        id: m.id,
        name: m.name,
        icon: m.icon,
        lastSeen: m.lastSeen,
        revision: m.revision,
        skillsOnly: m.skillsOnly,
        skillFiles: m.skillFiles,
        skillTargets: m.skillTargets,
        connectionTargets: m.connectionTargets,
        exclusions: rows.flatMap(row => excludedAgents(row, byItem).map(agent => ({ itemId: row.id, agent }))),
        overrides: choices.filter(e => !e.automatic).map(({ itemId, agent }) => ({ itemId, agent })),
        conflict: m.conflict,
        diskFree: m.diskFree,
        memoryFree: m.memoryFree,
        setup: m.setup,
        doctor: m.doctor,
        jobs: JSON.parse(m.jobs),
        sharesJobs: jobsAt !== null && jobsAt > Date.now() - 7 * 86_400_000,
        modelReport: m.modelReport,
        agentFiles: m.agentFiles,
        tailscale: m.discoveryId ? m.tailscale ?? { checkedAt: null, peers: null } : null,
      }
    }),
  }
}

export async function saveModelRule(db: Db, userId: string, workspaceId: string, edit: InferOutput<typeof ModelEdit>) {
  const workspace = await ownWorkspace(db, userId, workspaceId)
  const { machineId, target, defaults, remove } = edit
  const { revision } = workspace
  const stale = () => new HTTPError({ status: 409, message: "The workspace changed. Reload your settings and try again." })
  if (revision !== edit.revision) throw stale()
  const machines = await db.select({ id: everyplaceMachines.id }).from(everyplaceMachines).where(eq(everyplaceMachines.workspaceId, workspaceId))
  const paired = new Set(machines.map(m => m.id))
  if (machineId && !paired.has(machineId)) throw new HTTPError({ status: 404, message: "No computer with that id." })
  const rules = (workspace.modelRules ?? []).filter(rule =>
    (!rule.machineId || paired.has(rule.machineId)) && (rule.machineId !== machineId || rule.target !== target))
  if (!remove) rules.push({ machineId, target, defaults })
  if (rules.length > 128) throw new HTTPError({ status: 400, message: "A workspace can have up to 128 model settings." })
  const [updated] = await db.update(everyplaceWorkspaces)
    .set({ modelRules: rules, revision: revision + 1 })
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId), eq(everyplaceWorkspaces.revision, revision)))
    .returning({ revision: everyplaceWorkspaces.revision })
  if (!updated) throw stale()
  return updated
}

/** An unchanged library still needs a fresh revision to make watchers reapply missing files. */
export async function requestSync(db: Db, userId: string, workspaceId: string) {
  const [updated] = await db.update(everyplaceWorkspaces)
    .set({ revision: sql`${everyplaceWorkspaces.revision} + 1` })
    .where(and(eq(everyplaceWorkspaces.id, workspaceId), eq(everyplaceWorkspaces.userId, userId)))
    .returning({ revision: everyplaceWorkspaces.revision })
  if (!updated) throw notFound()
  return updated
}

/**
 * The Workspace instructions switch turns an agent off one instruction at a time, so a new
 * instruction stays off for agents with all shared instructions off. If there are no shared
 * instructions yet, only an explicit exclusion from an opt-in instruction counts.
 */
async function keepInstructionsOff(db: Db, workspaceId: string, itemId: string, machineId?: string) {
  const off = sql`
    WITH instructions AS (
      SELECT id, opt_in FROM loadout_items WHERE workspace_id = ${workspaceId} AND kind = 'instruction' AND id <> ${itemId}
    ), shared_count AS (SELECT count(*) AS total FROM instructions WHERE NOT opt_in)
    SELECT exclusions.machine_id, exclusions.agent FROM skill_exclusions AS exclusions
      JOIN instructions ON instructions.id = exclusions.item_id CROSS JOIN shared_count
    WHERE (NOT instructions.opt_in OR (shared_count.total = 0 AND NOT exclusions.automatic))
    GROUP BY exclusions.machine_id, exclusions.agent, shared_count.total
    HAVING shared_count.total = 0 OR count(*) = shared_count.total`
  if (machineId) {
    await db.run(sql`DELETE FROM skill_exclusions WHERE machine_id = ${machineId} AND item_id = ${itemId}
      AND (machine_id, agent) NOT IN (${off})`)
  } else {
    await db.run(sql`INSERT OR IGNORE INTO skill_exclusions (machine_id, item_id, agent)
      SELECT machine_id, ${itemId}, agent FROM (${off})`)
  }
}

async function workspaceInventory(db: Db, workspaceId: string) {
  const [inventory] = await db.select({ apps: connectionInventory.apps }).from(connectionInventory)
    .where(eq(connectionInventory.workspaceId, workspaceId))
  return inventory?.apps ?? []
}

async function preferenceSelection(db: Db, workspaceId: string, profile: string, input: ItemInput): Promise<ReadPreferenceSelection | undefined> {
  const [previous] = input.id ? await db.select({ name: everyplaceItems.name, optIn: everyplaceItems.optIn, body: everyplaceItems.body, selection: everyplaceItems.readPreference })
    .from(everyplaceItems).where(and(eq(everyplaceItems.id, input.id), eq(everyplaceItems.workspaceId, workspaceId))) : []
  const managed = previous?.selection || (previous?.optIn && previous.name === readPreferenceName)
  if (!managed && !(input.machineId && input.name === readPreferenceName)) return
  const machineId = input.id ? previous?.selection?.machineId ?? readPreferenceComputer(previous?.body ?? "") : input.machineId
  const conflict = () => new HTTPError({ status: 409, message: "Refresh the verified reads in Connections before saving this preference." })
  if (input.kind !== "instruction" || input.name !== readPreferenceName || !machineId || input.profile !== profile) throw conflict()
  const apps = verifiedReads(await workspaceInventory(db, workspaceId), await itemRows(db, workspaceId))
  if (!apps.length || input.body !== readPreference(apps, profile, machineId)) throw conflict()
  return { machineId, apps: apps.map(({ slug, itemId, readVersion }) => ({ slug, itemId, readVersion })) }
}

/** Creates an item without `id`, or updates one when `version` matches the stored one; else 409 with the stored item. */
export async function saveItem(db: Db, userId: string, workspaceId: string, input: ItemInput): Promise<Item> {
  const workspace = await ownWorkspace(db, userId, workspaceId)
  if (input.profile !== undefined && input.profile !== workspace.importProfile) {
    throw new HTTPError({ status: 409, message: "This import targets a different workspace." })
  }
  const now = Date.now()
  const source = input.source ?? ""
  let saved: Item | undefined
  try {
    if (!input.id) {
      const row = { id: newId("it_"), workspaceId, kind: input.kind, name: input.name, body: input.body, source, version: 1, updatedAt: now }
      if (input.machineId) {
        const [machine] = await db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
          .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, input.machineId)))
        if (!machine) throw new HTTPError({ status: 404, message: "No computer with that id in this workspace." })
      }
      const readPreference = await preferenceSelection(db, workspaceId, workspace.importProfile, input)
      const [created] = await db.insert(everyplaceItems).values({ ...row, optIn: !!input.machineId, readPreference }).returning()
      if (row.kind === "instruction") await keepInstructionsOff(db, workspaceId, row.id, input.machineId)
      saved = toItem(created!)
    } else {
      if (input.version === undefined) throw new HTTPError({ status: 400, message: "Pass the version you edited." })
      const readPreference = await preferenceSelection(db, workspaceId, workspace.importProfile, input)
      const [row] = await db
        .update(everyplaceItems)
        .set({ kind: input.kind, name: input.name, body: input.body, source, version: input.version + 1, updatedAt: now, readPreference })
        .where(and(eq(everyplaceItems.id, input.id), eq(everyplaceItems.workspaceId, workspaceId), eq(everyplaceItems.version, input.version), isNull(everyplaceItems.digest)))
        .returning()
      if (!row) {
        const [current] = await db
          .select()
          .from(everyplaceItems)
          .where(and(eq(everyplaceItems.id, input.id), eq(everyplaceItems.workspaceId, workspaceId)))
        if (!current) throw new HTTPError({ status: 404, message: "No item with that id." })
        if (current.digest) throw new HTTPError({ status: 409, message: "Use the skill release editor to publish a change." })
        throw new HTTPError({
          status: 409,
          message: "Someone saved this item after you opened it.",
          data: { current: toItem(current) },
        })
      }
      saved = toItem(row)
    }
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: `This workspace already has a ${input.kind} named ${input.name}.` })
    throw error
  }
  return saved
}

function toItem(row: typeof everyplaceItems.$inferSelect): Item {
  const { id, kind, name, body, source, version, updatedAt } = row
  return { id, kind, name, body, source, version, updatedAt,
    ...(row.files && { files: row.files, managed: true }),
    ...(row.grantId && { shared: true }),
    ...(row.optIn && { optIn: true }),
  }
}

export async function deleteItem(db: Db, userId: string, workspaceId: string, itemId: string) {
  await ownWorkspace(db, userId, workspaceId)
  const deleted = await db
    .delete(everyplaceItems)
    .where(and(eq(everyplaceItems.id, itemId), eq(everyplaceItems.workspaceId, workspaceId)))
    .returning({ id: everyplaceItems.id })
  if (!deleted.length) throw new HTTPError({ status: 404, message: "No item with that id." })
  return { ok: true as const }
}

/** A code shown once, as `ABCD-EFGH`. Only its hash is stored. */
export async function createPairing(db: Db, userId: string, workspaceId: string, skillsOnly = false) {
  await ownWorkspace(db, userId, workspaceId)
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  const raw = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("")
  const expiresAt = Date.now() + PAIRING_TTL_MS
  await db.insert(everyplacePairings).values({ codeHash: await sha256(raw), workspaceId, expiresAt, skillsOnly })
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt, skillsOnly }
}

export async function setPrimary(db: Db, userId: string, workspaceId: string, machineId: string | null, previous: string | null) {
  await ownWorkspace(db, userId, workspaceId)
  const current = everyplaceWorkspaces.primaryMachineId
  const [updated] = await db.update(everyplaceWorkspaces)
    .set({ primaryMachineId: machineId })
    .where(and(
      eq(everyplaceWorkspaces.id, workspaceId),
      previous === null ? isNull(current) : eq(current, previous),
      machineId === null ? undefined : exists(db.select({ id: everyplaceMachines.id }).from(everyplaceMachines)
        .where(and(eq(everyplaceMachines.workspaceId, workspaceId), eq(everyplaceMachines.id, machineId)))),
    ))
    .returning({ primaryMachineId: current })
  if (!updated) throw new HTTPError({ status: 409, message: "The computer list changed. Check the current primary and try again." })
  return updated
}

export async function updateMachine(db: Db, userId: string, workspaceId: string, machineId: string, edit: InferOutput<typeof MachineBody> | Pick<Machine, "icon">) {
  await ownWorkspace(db, userId, workspaceId)
  const [updated] = await db.update(everyplaceMachines).set(edit)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId)))
    .returning({ id: everyplaceMachines.id })
  if (!updated) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return updated
}

/** A device token can narrow its own sync. Only the workspace owner can widen it. */
export async function restrictToSkills(db: Db, machineId: string) {
  await db.update(everyplaceMachines).set({ skillsOnly: true }).where(eq(everyplaceMachines.id, machineId))
  return { skillsOnly: true }
}

export async function removeMachine(db: Db, userId: string, workspaceId: string, machineId: string) {
  await ownWorkspace(db, userId, workspaceId)
  const deleted = await db
    .delete(everyplaceMachines)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId)))
    .returning({ id: everyplaceMachines.id })
  if (!deleted.length) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return { ok: true as const }
}

/** Claims a pairing code once and returns the machine's token. The token is never shown again. */
export async function claimPairing(db: Db, code: string, name: string, restrict = false) {
  const now = Date.now()
  const [pairing] = await db
    .update(everyplacePairings)
    .set({ usedAt: now })
    .where(and(eq(everyplacePairings.codeHash, await sha256(normalizeCode(code))), isNull(everyplacePairings.usedAt), gt(everyplacePairings.expiresAt, now)))
    .returning()
  if (!pairing) throw new HTTPError({ status: 400, message: "That code is wrong, used or expired. Make a new one in Everyplace." })
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const token = "lo_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const machineId = newId("mc_")
  const skillsOnly = pairing.skillsOnly || restrict
  await db.insert(everyplaceMachines).values({
    skillsOnly,
    id: machineId,
    workspaceId: pairing.workspaceId,
    name,
    tokenHash: await sha256(token),
    lastSeen: now,
    createdAt: now,
  })
  const [workspace] = await db.select({ name: everyplaceWorkspaces.name }).from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.id, pairing.workspaceId))
  return { token, machineId, skillsOnly, workspaceId: pairing.workspaceId, workspaceName: workspace!.name }
}

/** Reads `Authorization: Bearer lo_...`. A removed computer gets 401 and must pair again. */
export async function machineFromToken(db: Db, authorization: string | null | undefined) {
  const token = authorization?.match(/^Bearer\s+(lo_[A-Za-z0-9_-]+)$/)?.[1]
  if (!token) throw new HTTPError({ status: 401, message: "Pair this computer first." })
  const [machine] = await db.select().from(everyplaceMachines).where(eq(everyplaceMachines.tokenHash, await sha256(token)))
  if (!machine) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  return machine
}

export async function teleproxyServer(db: Db, authorization: string | null, users: string) {
  const machine = await machineFromToken(db, authorization)
  const [workspace] = await db.select().from(everyplaceWorkspaces).where(eq(everyplaceWorkspaces.id, machine.workspaceId))
  if (!workspace || !canUseTeleproxy(workspace.userId, users))
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled for this workspace." })
  if (workspace.primaryMachineId !== machine.id)
    throw new HTTPError({ status: 403, message: "Run this command on the primary server selected in Teleproxy." })
  return { machineId: machine.id }
}

/** One outstanding read-only check per computer. A new request supersedes any previous one. */
export async function requestDoctor(db: Db, userId: string, workspaceId: string, machineId?: string) {
  await ownWorkspace(db, userId, workspaceId)
  const doctor = { id: newId("dc_"), requestedAt: Date.now() }
  const queued = await db.update(everyplaceMachines).set({ doctor })
    .where(and(eq(everyplaceMachines.workspaceId, workspaceId), machineId ? eq(everyplaceMachines.id, machineId) : undefined))
    .returning({ id: everyplaceMachines.id })
  if (machineId && !queued.length) throw notFound()
  return { ...doctor, computers: queued.length }
}

/**
 * One poll: records what the computer applied and how it is doing, then returns every item when the
 * workspace moved past `since`. A computer sends `since: -1` on start and after a lost connection.
 */
export async function deviceSync(db: Db, machine: typeof everyplaceMachines.$inferSelect, report: DeviceReport) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await readDeviceSync(db, machine, report)
    if (response) return response
  }
  throw new HTTPError({ status: 503, message: "The workspace changed during sync. Try again." })
}

async function readDeviceSync(db: Db, machine: typeof everyplaceMachines.$inferSelect, report: DeviceReport) {
  const [workspace] = await db.select({
    revision: everyplaceWorkspaces.revision, modelRules: everyplaceWorkspaces.modelRules,
    importProfile: everyplaceWorkspaces.importProfile, skillsOnly: everyplaceMachines.skillsOnly,
  }).from(everyplaceWorkspaces)
    .innerJoin(everyplaceMachines, eq(everyplaceMachines.workspaceId, everyplaceWorkspaces.id))
    .where(eq(everyplaceMachines.id, machine.id))
  if (!workspace) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  const { revision, skillsOnly } = workspace
  const items = report.since === revision ? null : await deviceItems(db, machine.id, machine.workspaceId, workspace.importProfile, skillsOnly, report)
  const sameRevision = exists(db.select({ id: everyplaceWorkspaces.id }).from(everyplaceWorkspaces)
    .where(and(eq(everyplaceWorkspaces.id, machine.workspaceId), eq(everyplaceWorkspaces.revision, revision))))
  const [recorded] = await db
    .update(everyplaceMachines)
    .set({
      lastSeen: Date.now(),
      skillFiles: report.skillFiles ?? false,
      skillTargets: report.skillTargets ?? false,
      connectionTargets: report.connectionTargets ?? false,
      revision: Math.min(report.applied, revision),
      conflict: report.conflict,
      diskFree: report.diskFree ?? null,
      memoryFree: report.memoryFree ?? null,
      jobs: JSON.stringify(report.jobs ?? []),
      // A poll without them means nothing changed since the last report.
      ...(report.modelReport && { modelReport: report.modelReport }),
      ...(report.agentFiles && { agentFiles: report.agentFiles }),
      setup: report.setup ? { ...report.setup, memoryPressure: report.memoryPressure } : null,
    })
    .where(and(eq(everyplaceMachines.id, machine.id), sameRevision))
    .returning({ id: everyplaceMachines.id })
  if (!recorded) return
  const response = {
    revision, items, ...(skillsOnly && { skillsOnly }),
    ...(machine.discoveryId && { discoveryId: machine.discoveryId }),
    ...(report.modelSettings && { modelRules: skillsOnly ? {} : deviceRules(workspace.modelRules ?? [], machine.id) }),
  }
  const check = machine.doctor
  if (!check || check.result) return response
  if (report.doctor?.id !== check.id) return { ...response, doctorId: check.id }

  // Match both the authenticated machine and its pending request, even if another run started during this poll.
  const result = {
    completedAt: Date.now(),
    changed: report.doctor.changed,
    mcp: report.doctorMcp,
    files: report.doctorFiles,
    disk: skillsOnly ? undefined : report.doctorDisk,
  }
  await db.update(everyplaceMachines)
    .set({ doctor: { ...check, result } })
    .where(and(eq(everyplaceMachines.id, machine.id), eq(everyplaceMachines.doctor, check)))
  return response
}

async function deviceItems(db: Db, machineId: string, workspaceId: string, profile: string, skillsOnly: boolean, { skillTargets, connectionTargets, skillFiles }: DeviceReport) {
  // A concurrent insert must not appear in the item list after we read its exclusions.
  const rows = await itemRows(db, workspaceId, skillsOnly)
  const exclusions = await db.select(targetColumns).from(skillExclusions).where(eq(skillExclusions.machineId, machineId))
  const byItem = Map.groupBy(exclusions, e => e.itemId)
  const active = rows.some(row => row.readPreference?.machineId === machineId)
    ? verifiedReads(await workspaceInventory(db, workspaceId), rows) : []
  return rows.flatMap(row => {
    const item = toItem(row)
    if (item.optIn && item.kind === "instruction" && item.name === readPreferenceName) {
      const selection = row.readPreference
      if (selection?.machineId !== machineId) return []
      const apps = active.filter(app => selection.apps.some(saved => saved.slug === app.slug && saved.itemId === app.itemId && saved.readVersion === app.readVersion))
      const body = readPreference(apps, profile, machineId)
      if (!body) return []
      item.body = body
    }
    if (item.kind !== "skill" && item.kind !== "connection" && item.kind !== "instruction") return [item]
    if (item.files && !skillFiles && Object.keys(item.files).length) return []
    const disabledAgents = excludedAgents(row, byItem)
    if (!disabledAgents.length) return [item]
    // Global instruction files are the only place that reads these; a client without them writes none.
    if (item.kind === "instruction") {
      if (item.optIn && disabledAgents.length === agentIds.length) return []
      return [{ ...item, disabledAgents }]
    }
    // A downgraded client reaches both agents with every skill and connection. Withhold restricted ones until it upgrades.
    if (!(item.kind === "skill" ? skillTargets : connectionTargets)) return []
    if ((item.kind === "connection" || item.optIn) && disabledAgents.length === skillAgents.length) return []
    return [{ ...item, disabledAgents }]
  })
}

export async function setDiscovery(db: Db, userId: string, workspaceId: string, machineId: string, enabled: boolean) {
  await ownWorkspace(db, userId, workspaceId)
  const [updated] = await db.update(everyplaceMachines)
    .set({ discoveryId: enabled ? newId("ts_") : null, tailscale: null })
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, workspaceId)))
    .returning({ id: everyplaceMachines.id })
  if (!updated) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return updated
}

// A late poll must not restore a list after disconnect, even if discovery has since been re-enabled.
export async function reportTailscale(db: Db, machineId: string, report: InferOutput<typeof TailscaleBody>) {
  const [updated] = await db.update(everyplaceMachines)
    .set({ tailscale: { checkedAt: Date.now(), peers: report.peers } })
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.discoveryId, report.discoveryId)))
    .returning({ id: everyplaceMachines.id })
  return { shared: !!updated }
}

export async function verifyBundlePeer(db: Db, source: typeof everyplaceMachines.$inferSelect, request: InferOutput<typeof BundlePeer>) {
  const { machineId, expires, revision, proof } = request
  const [peer] = await db.select({ key: everyplaceMachines.tokenHash }).from(everyplaceMachines)
    .where(and(eq(everyplaceMachines.id, machineId), eq(everyplaceMachines.workspaceId, source.workspaceId)))
  const now = Date.now()
  if (peer && expires > now && expires <= now + 120_000 && machineId !== source.id) {
    const encode = (s: string) => new TextEncoder().encode(s)
    const key = await crypto.subtle.importKey("raw", encode(peer.key), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
    const message = encode(["bundle", source.id, machineId, revision, expires].join(":"))
    if (await crypto.subtle.verify("HMAC", key, Buffer.from(proof, "hex"), message))
      return { machineId, source: source.id }
  }
  throw new HTTPError({ status: 403, message: "The receiving computer could not be verified." })
}
