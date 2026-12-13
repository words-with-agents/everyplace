import { and, asc, eq, exists, gt, isNull, sql } from "drizzle-orm"
import type { SQLiteAsyncDatabase } from "drizzle-orm/sqlite-core"
import type { InferOutput } from "valibot"
import type { SkillTargetBody, SyncBody, TailscaleBody, WorkspaceSettings } from "./loadout-schemas.ts"
import { HTTPError } from "h3"
import { canUseTeleproxy } from "./access.ts"
import { loadoutItems, loadoutMachines, loadoutPairings, loadoutWorkspaces, skillExclusions } from "../databases/default/loadout.ts"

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
  lastSeen: number
  revision: number
  skillFiles: boolean
  skillTargets: boolean
  exclusions: Pick<typeof skillExclusions.$inferSelect, "itemId" | "agent">[]
  conflict: boolean
  diskFree: number | null
  memoryFree: number | null
  doctor: typeof loadoutMachines.$inferSelect.doctor
  jobs: string[]
  tailscale: { checkedAt: number | null; peers: InferOutput<typeof TailscaleBody>["peers"] } | null
}
export interface ItemInput {
  id?: string
  kind: ItemKind
  name: string
  body: string
  source?: string
  profile?: string
  version?: number
}
export type DeviceReport = InferOutput<typeof SyncBody>

export const DEFAULT_WORKSPACES = ["Personal", "Work"]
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

/** Lists the user's workspaces, creating Personal and Work the first time. */
export async function listWorkspaces(db: Db, userId: string, includeLogos = false) {
  const find = () =>
    db
      .select({ id: loadoutWorkspaces.id, name: loadoutWorkspaces.name, ...(includeLogos && { logo: loadoutWorkspaces.logo }) })
      .from(loadoutWorkspaces)
      .where(eq(loadoutWorkspaces.userId, userId))
      .orderBy(asc(loadoutWorkspaces.createdAt), asc(loadoutWorkspaces.name))
  const found = await find()
  if (found.length) return found
  const now = Date.now()
  await db
    .insert(loadoutWorkspaces)
    .values(DEFAULT_WORKSPACES.map((name, i) => ({ id: newId("ws_"), userId, name, importProfile: name, createdAt: now + i })))
    .onConflictDoNothing()
  return find()
}

export async function createWorkspace(db: Db, userId: string, name: string) {
  const row = { id: newId("ws_"), userId, name, createdAt: Date.now() }
  try {
    const [created] = await db.insert(loadoutWorkspaces).values({ ...row, importProfile: name })
      .onConflictDoNothing({ target: [loadoutWorkspaces.userId, loadoutWorkspaces.importProfile] })
      .returning({ id: loadoutWorkspaces.id })
    if (!created) await db.insert(loadoutWorkspaces).values({ ...row, importProfile: row.id })
  } catch (error) {
    if (isUniqueViolation(error)) throw new HTTPError({ status: 409, message: "You already have a workspace with that name." })
    throw error
  }
  return { id: row.id, name: row.name }
}

export async function updateWorkspace(db: Db, userId: string, workspaceId: string, settings: InferOutput<typeof WorkspaceSettings>) {
  try {
    const [updated] = await db.update(loadoutWorkspaces)
      .set(settings)
      .where(and(eq(loadoutWorkspaces.id, workspaceId), eq(loadoutWorkspaces.userId, userId)))
      .returning({ id: loadoutWorkspaces.id })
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
    .from(loadoutWorkspaces)
    .where(and(eq(loadoutWorkspaces.id, workspaceId), eq(loadoutWorkspaces.userId, userId)))
  if (!row) throw notFound()
  return row
}

async function itemsOf(db: Db, workspaceId: string): Promise<Item[]> {
  const rows = await db.select()
    .from(loadoutItems)
    .where(eq(loadoutItems.workspaceId, workspaceId))
    .orderBy(asc(loadoutItems.kind), asc(loadoutItems.name))
  return rows.map(toItem)
}

const targetColumns = { itemId: skillExclusions.itemId, agent: skillExclusions.agent }

export async function setSkillTarget(db: Db, userId: string, workspaceId: string, machineId: string, target: InferOutput<typeof SkillTargetBody>) {
  await ownWorkspace(db, userId, workspaceId)
  const { itemId, agent, enabled } = target
  const [machine] = await db.select({ supported: loadoutMachines.skillTargets, skillFiles: loadoutMachines.skillFiles, files: loadoutItems.files }).from(loadoutMachines)
    .innerJoin(loadoutItems, eq(loadoutItems.workspaceId, loadoutMachines.workspaceId))
    .where(and(eq(loadoutMachines.workspaceId, workspaceId), eq(loadoutMachines.id, machineId),
      eq(loadoutItems.kind, "skill"), eq(loadoutItems.id, itemId)))
  if (!machine) throw new HTTPError({ status: 404, message: "No matching skill and computer." })
  if (!machine.supported || (enabled && !machine.skillFiles && machine.files && Object.keys(machine.files).length)) throw new HTTPError({ status: 409, message: "Update the CLI on this computer first." })
  if (enabled) {
    await db.delete(skillExclusions).where(and(eq(skillExclusions.machineId, machineId),
      eq(skillExclusions.itemId, itemId), eq(skillExclusions.agent, agent)))
  } else {
    await db.insert(skillExclusions).values({ machineId, itemId, agent }).onConflictDoNothing()
  }
  const { revision } = await ownWorkspace(db, userId, workspaceId)
  return { revision }
}

export async function getWorkspace(db: Db, userId: string, workspaceId: string) {
  const workspace = await ownWorkspace(db, userId, workspaceId)
  const [items, machines, exclusions] = await Promise.all([
    itemsOf(db, workspaceId),
    db.select().from(loadoutMachines).where(eq(loadoutMachines.workspaceId, workspaceId)).orderBy(asc(loadoutMachines.createdAt)),
    db.select({ ...targetColumns, machineId: skillExclusions.machineId }).from(skillExclusions)
      .innerJoin(loadoutMachines, eq(loadoutMachines.id, skillExclusions.machineId))
      .where(eq(loadoutMachines.workspaceId, workspaceId)),
  ])
  return {
    id: workspace.id,
    name: workspace.name,
    importProfile: workspace.importProfile,
    revision: workspace.revision,
    agentAccess: workspace.agentAccess,
    agentUsageAccess: workspace.agentUsageAccess,
    primaryMachineId: workspace.primaryMachineId,
    items,
    machines: machines.map(
      (m): Machine => ({
        id: m.id,
        name: m.name,
        lastSeen: m.lastSeen,
        revision: m.revision,
        skillFiles: m.skillFiles,
        skillTargets: m.skillTargets,
        exclusions: exclusions.filter(e => e.machineId === m.id).map(({ itemId, agent }) => ({ itemId, agent })),
        conflict: m.conflict,
        diskFree: m.diskFree,
        memoryFree: m.memoryFree,
        doctor: m.doctor,
        jobs: JSON.parse(m.jobs),
        tailscale: m.discoveryId ? m.tailscale ?? { checkedAt: null, peers: null } : null,
      }),
    ),
  }
}

/** An unchanged library still needs a fresh revision to make watchers reapply missing files. */
export async function requestSync(db: Db, userId: string, workspaceId: string) {
  const [updated] = await db.update(loadoutWorkspaces)
    .set({ revision: sql`${loadoutWorkspaces.revision} + 1` })
    .where(and(eq(loadoutWorkspaces.id, workspaceId), eq(loadoutWorkspaces.userId, userId)))
    .returning({ revision: loadoutWorkspaces.revision })
  if (!updated) throw notFound()
  return updated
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
      await db.insert(loadoutItems).values(row)
      saved = { id: row.id, kind: row.kind, name: row.name, body: row.body, source, version: 1, updatedAt: now }
    } else {
      if (input.version === undefined) throw new HTTPError({ status: 400, message: "Pass the version you edited." })
      const [row] = await db
        .update(loadoutItems)
        .set({ kind: input.kind, name: input.name, body: input.body, source, version: input.version + 1, updatedAt: now })
        .where(and(eq(loadoutItems.id, input.id), eq(loadoutItems.workspaceId, workspaceId), eq(loadoutItems.version, input.version), isNull(loadoutItems.digest)))
        .returning()
      if (!row) {
        const [current] = await db
          .select()
          .from(loadoutItems)
          .where(and(eq(loadoutItems.id, input.id), eq(loadoutItems.workspaceId, workspaceId)))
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

function toItem(row: typeof loadoutItems.$inferSelect): Item {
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
    .delete(loadoutItems)
    .where(and(eq(loadoutItems.id, itemId), eq(loadoutItems.workspaceId, workspaceId)))
    .returning({ id: loadoutItems.id })
  if (!deleted.length) throw new HTTPError({ status: 404, message: "No item with that id." })
  return { ok: true as const }
}

/** A code shown once, as `ABCD-EFGH`. Only its hash is stored. */
export async function createPairing(db: Db, userId: string, workspaceId: string) {
  await ownWorkspace(db, userId, workspaceId)
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  const raw = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("")
  const expiresAt = Date.now() + PAIRING_TTL_MS
  await db.insert(loadoutPairings).values({ codeHash: await sha256(raw), workspaceId, expiresAt })
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt }
}

export async function setPrimary(db: Db, userId: string, workspaceId: string, machineId: string | null, previous: string | null) {
  await ownWorkspace(db, userId, workspaceId)
  const current = loadoutWorkspaces.primaryMachineId
  const [updated] = await db.update(loadoutWorkspaces)
    .set({ primaryMachineId: machineId })
    .where(and(
      eq(loadoutWorkspaces.id, workspaceId),
      previous === null ? isNull(current) : eq(current, previous),
      machineId === null ? undefined : exists(db.select({ id: loadoutMachines.id }).from(loadoutMachines)
        .where(and(eq(loadoutMachines.workspaceId, workspaceId), eq(loadoutMachines.id, machineId)))),
    ))
    .returning({ primaryMachineId: current })
  if (!updated) throw new HTTPError({ status: 409, message: "The computer list changed. Check the current primary and try again." })
  return updated
}

export async function removeMachine(db: Db, userId: string, workspaceId: string, machineId: string) {
  await ownWorkspace(db, userId, workspaceId)
  const deleted = await db
    .delete(loadoutMachines)
    .where(and(eq(loadoutMachines.id, machineId), eq(loadoutMachines.workspaceId, workspaceId)))
    .returning({ id: loadoutMachines.id })
  if (!deleted.length) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return { ok: true as const }
}

/** Claims a pairing code once and returns the machine's token. The token is never shown again. */
export async function claimPairing(db: Db, code: string, name: string) {
  const now = Date.now()
  const [pairing] = await db
    .update(loadoutPairings)
    .set({ usedAt: now })
    .where(and(eq(loadoutPairings.codeHash, await sha256(normalizeCode(code))), isNull(loadoutPairings.usedAt), gt(loadoutPairings.expiresAt, now)))
    .returning()
  if (!pairing) throw new HTTPError({ status: 400, message: "That code is wrong, used or expired. Make a new one in Loadout." })
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const token = "lo_" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const machineId = newId("mc_")
  await db.insert(loadoutMachines).values({
    id: machineId,
    workspaceId: pairing.workspaceId,
    name,
    tokenHash: await sha256(token),
    lastSeen: now,
    createdAt: now,
  })
  const [workspace] = await db.select({ name: loadoutWorkspaces.name }).from(loadoutWorkspaces).where(eq(loadoutWorkspaces.id, pairing.workspaceId))
  return { token, machineId, workspaceId: pairing.workspaceId, workspaceName: workspace!.name }
}

/** Reads `Authorization: Bearer lo_...`. A removed computer gets 401 and must pair again. */
export async function machineFromToken(db: Db, authorization: string | null | undefined) {
  const token = authorization?.match(/^Bearer\s+(lo_[A-Za-z0-9_-]+)$/)?.[1]
  if (!token) throw new HTTPError({ status: 401, message: "Pair this computer first." })
  const [machine] = await db.select().from(loadoutMachines).where(eq(loadoutMachines.tokenHash, await sha256(token)))
  if (!machine) throw new HTTPError({ status: 401, message: "This computer was removed. Pair it again." })
  return machine
}

export async function teleproxyServer(db: Db, authorization: string | null, users: string) {
  const machine = await machineFromToken(db, authorization)
  const [workspace] = await db.select().from(loadoutWorkspaces).where(eq(loadoutWorkspaces.id, machine.workspaceId))
  if (!workspace || !canUseTeleproxy(workspace.userId, users))
    throw new HTTPError({ status: 403, message: "Teleproxy is disabled for this workspace." })
  if (workspace.primaryMachineId !== machine.id)
    throw new HTTPError({ status: 403, message: "Run this command on the primary server selected in Teleproxy." })
  return { machineId: machine.id }
}

/** One outstanding read-only check per computer. A new request supersedes any previous one. */
export async function requestDoctor(db: Db, userId: string, workspaceId: string) {
  await ownWorkspace(db, userId, workspaceId)
  const doctor = { id: newId("dc_"), requestedAt: Date.now() }
  const queued = await db.update(loadoutMachines).set({ doctor })
    .where(eq(loadoutMachines.workspaceId, workspaceId))
    .returning({ id: loadoutMachines.id })
  return { ...doctor, computers: queued.length }
}

/**
 * One poll: records what the computer applied and how it is doing, then returns every item when the
 * workspace moved past `since`. A computer sends `since: -1` on start and after a lost connection.
 */
export async function deviceSync(db: Db, machine: typeof loadoutMachines.$inferSelect, report: DeviceReport) {
  const [workspace] = await db.select({ revision: loadoutWorkspaces.revision }).from(loadoutWorkspaces).where(eq(loadoutWorkspaces.id, machine.workspaceId))
  const revision = workspace!.revision
  await db
    .update(loadoutMachines)
    .set({
      lastSeen: Date.now(),
      skillFiles: report.skillFiles ?? false,
      skillTargets: report.skillTargets ?? false,
      revision: Math.min(report.applied, revision),
      conflict: report.conflict,
      diskFree: report.diskFree ?? null,
      memoryFree: report.memoryFree ?? null,
      jobs: JSON.stringify(report.jobs ?? []),
    })
    .where(eq(loadoutMachines.id, machine.id))
  const items = report.since === revision ? null : await deviceItems(db, machine.id, machine.workspaceId, report.skillTargets, report.skillFiles)
  const response = machine.discoveryId ? { revision, items, discoveryId: machine.discoveryId } : { revision, items }
  const check = machine.doctor
  if (!check || check.result) return response
  if (report.doctor?.id !== check.id) return { ...response, doctorId: check.id }

  // Match both the authenticated machine and its pending request, even if another run started during this poll.
  await db.update(loadoutMachines)
    .set({ doctor: { ...check, result: { completedAt: Date.now(), changed: report.doctor.changed } } })
    .where(and(eq(loadoutMachines.id, machine.id), eq(loadoutMachines.doctor, check)))
  return response
}

async function deviceItems(db: Db, machineId: string, workspaceId: string, supported = false, skillFiles = false) {
  const [items, exclusions] = await Promise.all([
    itemsOf(db, workspaceId),
    db.select(targetColumns).from(skillExclusions).where(eq(skillExclusions.machineId, machineId)),
  ])
  return items.flatMap(item => {
    if (item.kind !== "skill") return [item]
    if (item.files && !skillFiles && Object.keys(item.files).length) return []
    const disabledAgents = exclusions.filter(e => e.itemId === item.id).map(e => e.agent)
    if (!disabledAgents.length) return [item]
    // A downgraded client links every skill to both agents. Withhold restricted skills until it upgrades.
    if (!supported || (item.optIn && disabledAgents.length === 2)) return []
    return [{ ...item, disabledAgents }]
  })
}

export async function setDiscovery(db: Db, userId: string, workspaceId: string, machineId: string, enabled: boolean) {
  await ownWorkspace(db, userId, workspaceId)
  const [updated] = await db.update(loadoutMachines)
    .set({ discoveryId: enabled ? newId("ts_") : null, tailscale: null })
    .where(and(eq(loadoutMachines.id, machineId), eq(loadoutMachines.workspaceId, workspaceId)))
    .returning({ id: loadoutMachines.id })
  if (!updated) throw new HTTPError({ status: 404, message: "No computer with that id." })
  return updated
}

// A late poll must not restore a list after disconnect, even if discovery has since been re-enabled.
export async function reportTailscale(db: Db, machineId: string, report: InferOutput<typeof TailscaleBody>) {
  const [updated] = await db.update(loadoutMachines)
    .set({ tailscale: { checkedAt: Date.now(), peers: report.peers } })
    .where(and(eq(loadoutMachines.id, machineId), eq(loadoutMachines.discoveryId, report.discoveryId)))
    .returning({ id: loadoutMachines.id })
  return { shared: !!updated }
}
