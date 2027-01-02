import { skillAgents, type Agent, type SkillAgent } from "./agents.ts"
import type { Inventory } from "./connection-inventory"
import type { Item, Machine, MachineBlobField, MachineUpdate, WorkspaceUpdate } from "../server/utils/everyplace"

export type { Item, Machine }
export type { View } from "./workspace-routes"
export type Kind = Item["kind"]

export interface TargetRuleItem {
  id: string
  kind: Item["kind"]
  optIn?: boolean | null
  targetDefaults?: Partial<Record<SkillAgent, boolean>> | null
}

export interface TargetChoice {
  itemId: string
  agent: Agent
  enabled: boolean
  automatic: boolean
}

const sortedSkillAgents: readonly SkillAgent[] = skillAgents.map(a => a.id).sort()

/** Pure effective exclusions for one item on one computer, shared by server and client. */
export function excludedAgents(item: TargetRuleItem, targets: ReadonlyMap<string, readonly TargetChoice[]>): Agent[] {
  const choices = targets.get(item.id)
  if (item.kind === "instruction") return choices ? choices.map(t => t.agent) : []
  if (item.kind === "script") return []
  const out: Agent[] = []
  for (let i = 0; i < sortedSkillAgents.length; i++) {
    const agent = sortedSkillAgents[i]!
    const manual = choices?.find(t => !t.automatic && t.agent === agent)
    const enabled = manual ? manual.enabled : (item.targetDefaults?.[agent] ?? !item.optIn)
    if (!enabled) out.push(agent)
  }
  return out
}

export interface TailscalePeer {
  id: string
  name: string
  online: boolean
}

export interface WorkspaceDetail extends WorkspaceUpdate {
  items: Item[]
  inventory?: Inventory
  /** Per-machine static blob digests, aligned with `machines`. */
  blobTags?: string[]
  /** Per-machine target/exclusion digests, aligned with `machines`. */
  targetTags?: string[]
}

export type WorkspacePoll = Omit<WorkspaceUpdate, "machines"> & {
  machines: MachineUpdate[]
  inventory?: Inventory
  blobTags?: string[]
  targetTags?: string[]
  /** The items written after the revision the poll sent, and how many items the workspace has now. */
  delta?: { items: Item[]; count: number }
}

const MAX_PER_MACHINE_BLOBS_PARAM = 3500
const MACHINE_BLOB_FIELDS: readonly MachineBlobField[] = ["icon", "doctor", "modelReport", "agentFiles"]

/** Order-independent 64-bit fingerprint over per-machine blob tags, for workspaces too large for per-machine query entries. */
export function combinedMachineBlobsTag(entries: readonly (readonly [string, string])[]): string {
  const sorted = [...entries].sort(([a], [b]) => Number(a > b) - Number(a < b))
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (const [id, tag] of sorted) {
    const part = `${id}:${tag}\0`
    for (let i = 0; i < part.length; i++) {
      const ch = part.charCodeAt(i)
      h1 = Math.imul(h1 ^ ch, 2654435761)
      h2 = Math.imul(h2 ^ ch, 1597334677)
    }
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")
}

/** Encodes held per-machine digests for a poll query parameter (`blobs` or `targets`). */
export function encodeMachineTags(machines: readonly { id: string }[], tags?: readonly string[]): string | undefined {
  if (!tags || tags.length !== machines.length || !machines.length) return undefined
  const entries = machines.map((machine, i) => [machine.id, tags[i]!] as const)
  const encoded = entries.map(([id, tag]) => `${id}:${tag}`).join(",")
  return encoded.length <= MAX_PER_MACHINE_BLOBS_PARAM ? encoded : `*:${combinedMachineBlobsTag(entries)}`
}

export const TARGETS_TAG_PREFIX = "v2:"

export const encodeMachineBlobs = encodeMachineTags

/** Encodes held per-machine override digests (`v2:` marks clients that derive exclusions from merged items). */
export function encodeMachineTargets(machines: readonly { id: string }[], tags?: readonly string[]): string | undefined {
  const encoded = encodeMachineTags(machines, tags)
  return encoded ? `${TARGETS_TAG_PREFIX}${encoded}` : undefined
}

function sameRecord(a: Record<string, unknown> | null | undefined, b: Record<string, unknown> | null | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => Object.hasOwn(b, key) && a[key] === b[key])
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((value, i) => value === b[i])
}

function sameMachine(a: Machine, b: Machine): boolean {
  return a.id === b.id
    && a.name === b.name
    && a.icon === b.icon
    && a.lastSeen === b.lastSeen
    && a.revision === b.revision
    && a.skillsOnly === b.skillsOnly
    && a.skillFiles === b.skillFiles
    && a.skillTargets === b.skillTargets
    && a.connectionTargets === b.connectionTargets
    && a.conflict === b.conflict
    && a.diskFree === b.diskFree
    && a.memoryFree === b.memoryFree
    && a.sharesJobs === b.sharesJobs
    && a.exclusions === b.exclusions
    && a.overrides === b.overrides
    && sameOptionalJson(a.setup, b.setup)
    && a.doctor === b.doctor
    && a.modelReport === b.modelReport
    && a.agentFiles === b.agentFiles
    && sameOptionalJson(a.tailscale, b.tailscale)
    && Object.hasOwn(a, "cua") === Object.hasOwn(b, "cua")
    && sameStrings(a.jobs, b.jobs)
    && sameRecord(a.load, b.load)
    && sameRecord(a.cua, b.cua)
    && sameRecord(a.accountSelection, b.accountSelection)
}

function sameOptionalJson(a: unknown, b: unknown): boolean {
  return a === b || (a !== undefined && b !== undefined && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b))
}

function sameExclusions(a: Machine["exclusions"], b: Machine["exclusions"]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.itemId !== b[i]!.itemId || a[i]!.agent !== b[i]!.agent) return false
  }
  return true
}

function deriveMachineExclusions(
  held: Machine,
  prevById: ReadonlyMap<string, Item>,
  items: readonly Item[],
  kindChangedIds: ReadonlySet<string>,
): Machine["exclusions"] | null {
  if (kindChangedIds.size > 0) {
    for (let i = 0; i < held.overrides.length; i++) {
      if (kindChangedIds.has(held.overrides[i]!.itemId)) return null
    }
    for (let i = 0; i < held.exclusions.length; i++) {
      const entry = held.exclusions[i]!
      if (kindChangedIds.has(entry.itemId) && prevById.get(entry.itemId)?.kind === "instruction") return null
    }
  }
  const prevExcluded = new Set<string>()
  const targets = new Map<string, TargetChoice[]>()
  for (let i = 0; i < held.exclusions.length; i++) {
    const entry = held.exclusions[i]!
    prevExcluded.add(`${entry.itemId}\0${entry.agent}`)
    if (prevById.get(entry.itemId)?.kind === "instruction") {
      let list = targets.get(entry.itemId)
      if (!list) targets.set(entry.itemId, list = [])
      list.push({ itemId: entry.itemId, agent: entry.agent, enabled: false, automatic: false })
    }
  }
  for (let i = 0; i < held.overrides.length; i++) {
    const entry = held.overrides[i]!
    if (prevById.get(entry.itemId)?.kind === "instruction") continue
    let list = targets.get(entry.itemId)
    if (!list) targets.set(entry.itemId, list = [])
    list.push({
      itemId: entry.itemId,
      agent: entry.agent,
      enabled: !prevExcluded.has(`${entry.itemId}\0${entry.agent}`),
      automatic: false,
    })
  }
  const next: Machine["exclusions"] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const agents = excludedAgents(item, targets)
    for (let j = 0; j < agents.length; j++) {
      next.push({ itemId: item.id, agent: agents[j]! })
    }
  }
  return sameExclusions(held.exclusions, next) ? held.exclusions : next
}

/** The server's order for kind and name: SQLite compares them as plain text. */
const byKindAndName = (a: Item, b: Item) => a.kind === b.kind ? Number(a.name > b.name) - Number(a.name < b.name) : Number(a.kind > b.kind) - Number(a.kind < b.kind)

function preserveHydratedItem(next: Item, prev: Item | undefined): Item {
  if (!prev || prev.version !== next.version) return next
  const keepFiles = next.files === undefined && prev.files !== undefined
  const keepBody = Boolean(next.bodyDeferred) && !prev.bodyDeferred
  if (!keepFiles && !keepBody) return next
  if (keepBody) {
    const { bodyDeferred: _deferred, bodyLength: _length, ...rest } = next
    return { ...rest, body: prev.body, ...(keepFiles && { files: prev.files }) }
  }
  return { ...next, files: prev.files }
}

/**
 * The workspace after a poll that sent `have: previous.revision`, or null when the caller has to read it in full: an item
 * was removed (the delta carries no removals, so the count differs), the poll left out the targets or static blobs of a
 * computer `previous` lacks (pairing a computer does not move the revision), or it left out the items of another revision
 * in a way this build does not know.
 */
export function applyWorkspacePoll(previous: WorkspaceDetail, update: WorkspacePoll): WorkspaceDetail | null {
  const { delta, ...rest } = update
  let items = update.items ?? previous.items
  let itemsAffectTargets = false
  let prevById: Map<string, Item> | undefined
  const ensurePrevById = () => (prevById ??= new Map(previous.items.map(item => [item.id, item])))
  const kindChangedIds = new Set<string>()
  const inspectItems = (changedItems: readonly Item[], fullList: boolean) => {
    if (!changedItems.length) return
    const byId = ensurePrevById()
    for (let i = 0; i < changedItems.length; i++) {
      const next = changedItems[i]!
      const prev = byId.get(next.id)
      if (!prev) {
        if (fullList || next.kind !== "script") itemsAffectTargets = true
        continue
      }
      if (prev.kind !== next.kind) {
        itemsAffectTargets = true
        kindChangedIds.add(next.id)
        continue
      }
      if (
        prev.name !== next.name
        || Boolean(prev.optIn) !== Boolean(next.optIn)
        || !sameRecord(prev.targetDefaults, next.targetDefaults)
      ) {
        itemsAffectTargets = true
      }
    }
  }
  if (!update.items && update.revision !== previous.revision) {
    if (!delta) return null
    if (!delta.items.length) {
      if (previous.items.length !== delta.count) return null
    } else {
      const byId = ensurePrevById()
      const deltaItems = delta.items.map(item => preserveHydratedItem(item, byId.get(item.id)))
      const changed = new Set(deltaItems.map(item => item.id))
      items = [...previous.items.filter(item => !changed.has(item.id)), ...deltaItems].sort(byKindAndName)
      if (items.length !== delta.count) return null
      inspectItems(deltaItems, false)
    }
  } else if (update.items) {
    const byId = ensurePrevById()
    items = update.items.map(item => preserveHydratedItem(item, byId.get(item.id)))
    if (items.length !== previous.items.length) {
      itemsAffectTargets = true
    } else {
      inspectItems(items, true)
    }
  }
  const known = new Map(previous.machines.map((machine, i) => [machine.id, { machine, tag: previous.blobTags?.[i], targetTag: previous.targetTags?.[i] }]))
  const machines: Machine[] = []
  let allMachinesSame = update.machines.length === previous.machines.length
  let anyOmittedBlobs = false
  let anyOmittedTargets = false
  const restoredTags: string[] = []
  const restoredTargetTags: string[] = []
  for (let i = 0; i < update.machines.length; i++) {
    const machine = update.machines[i]!
    const entry = known.get(machine.id)
    const held = entry?.machine
    const targetsOmitted = machine.exclusions === undefined || machine.overrides === undefined
    if (targetsOmitted) anyOmittedTargets = true
    const overrides = machine.overrides ?? held?.overrides
    if (!overrides) return null
    let exclusions: Machine["exclusions"] | undefined
    if (machine.exclusions !== undefined) {
      exclusions = machine.exclusions
    } else if (!held) {
      return null
    } else if (itemsAffectTargets) {
      const derived = deriveMachineExclusions(held, prevById!, items, kindChangedIds)
      if (!derived) return null
      exclusions = derived
    } else {
      exclusions = held.exclusions
    }
    const omittedBlobs = MACHINE_BLOB_FIELDS.some(field => machine[field] === undefined)
    if (omittedBlobs) {
      if (!held) return null
      anyOmittedBlobs = true
    }
    if (!update.blobTags && entry?.tag !== undefined) restoredTags.push(entry.tag)
    if (!update.targetTags && entry?.targetTag !== undefined) restoredTargetTags.push(entry.targetTag)
    const merged: Machine = {
      ...machine,
      exclusions,
      overrides,
      setup: held && sameOptionalJson(held.setup, machine.setup) ? held.setup : machine.setup,
      tailscale: held && sameOptionalJson(held.tailscale, machine.tailscale) ? held.tailscale : machine.tailscale,
      icon: machine.icon !== undefined ? machine.icon : held!.icon,
      doctor: machine.doctor !== undefined ? machine.doctor : held!.doctor,
      modelReport: machine.modelReport !== undefined ? machine.modelReport : held!.modelReport,
      agentFiles: machine.agentFiles !== undefined ? machine.agentFiles : held!.agentFiles,
    }
    if (held && sameMachine(held, merged)) {
      machines.push(held)
      if (previous.machines[i] !== held) allMachinesSame = false
    } else {
      machines.push(merged)
      allMachinesSame = false
    }
  }
  const blobTags = update.blobTags ?? (anyOmittedBlobs && restoredTags.length === machines.length ? restoredTags : undefined)
  const hasBlobTags = blobTags !== undefined
  const targetTags = update.targetTags ?? (anyOmittedTargets && restoredTargetTags.length === machines.length ? restoredTargetTags : undefined)
  const hasTargetTags = targetTags !== undefined
  const sameInventory = Object.hasOwn(previous, "inventory") === Object.hasOwn(rest, "inventory")
    && sameOptionalJson(previous.inventory, rest.inventory)
  const sameModelRules = sameOptionalJson(previous.modelRules, rest.modelRules)
  if (
    allMachinesSame
    && items === previous.items
    && previous.id === rest.id
    && previous.name === rest.name
    && previous.importProfile === rest.importProfile
    && previous.revision === rest.revision
    && previous.agentAccess === rest.agentAccess
    && previous.agentUsageAccess === rest.agentUsageAccess
    && previous.shareSessions === rest.shareSessions
    && previous.agentMemory === rest.agentMemory
    && previous.primaryMachineId === rest.primaryMachineId
    && sameInventory
    && Object.hasOwn(previous, "blobTags") === hasBlobTags
    && sameStrings(previous.blobTags, blobTags)
    && Object.hasOwn(previous, "targetTags") === hasTargetTags
    && sameStrings(previous.targetTags, targetTags)
    && sameModelRules
  ) {
    return previous
  }
  return {
    ...rest,
    ...(sameInventory && Object.hasOwn(previous, "inventory") && { inventory: previous.inventory }),
    modelRules: sameModelRules ? previous.modelRules : rest.modelRules,
    items,
    machines,
    ...(hasBlobTags && { blobTags }),
    ...(hasTargetTags && { targetTags }),
  }
}
