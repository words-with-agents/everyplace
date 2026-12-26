import type { Inventory } from "./connection-inventory"
import type { Item, Machine, MachineBlobField, MachineUpdate, WorkspaceUpdate } from "../server/utils/everyplace"

export type { Item, Machine }
export type { View } from "./workspace-routes"
export type Kind = Item["kind"]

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
const MACHINE_BLOB_FIELDS: readonly MachineBlobField[] = ["icon", "setup", "doctor", "modelReport", "agentFiles", "tailscale"]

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

export const encodeMachineBlobs = encodeMachineTags
export const encodeMachineTargets = encodeMachineTags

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
    && a.setup === b.setup
    && a.doctor === b.doctor
    && a.modelReport === b.modelReport
    && a.agentFiles === b.agentFiles
    && a.tailscale === b.tailscale
    && Object.hasOwn(a, "cua") === Object.hasOwn(b, "cua")
    && sameStrings(a.jobs, b.jobs)
    && sameRecord(a.load, b.load)
    && sameRecord(a.cua, b.cua)
    && sameRecord(a.accountSelection, b.accountSelection)
}

function sameOptionalJson(a: unknown, b: unknown): boolean {
  return a === b || (a !== undefined && b !== undefined && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b))
}

/** The server's order for kind and name: SQLite compares them as plain text. */
const byKindAndName = (a: Item, b: Item) => a.kind === b.kind ? Number(a.name > b.name) - Number(a.name < b.name) : Number(a.kind > b.kind) - Number(a.kind < b.kind)

/**
 * The workspace after a poll that sent `have: previous.revision`, or null when the caller has to read it in full: an item
 * was removed (the delta carries no removals, so the count differs), the poll left out the targets or static blobs of a
 * computer `previous` lacks (pairing a computer does not move the revision), or it left out the items of another revision
 * in a way this build does not know.
 */
export function applyWorkspacePoll(previous: WorkspaceDetail, update: WorkspacePoll): WorkspaceDetail | null {
  const { delta, ...rest } = update
  let items = update.items ?? previous.items
  if (!update.items && update.revision !== previous.revision) {
    if (!delta) return null
    const changed = new Set(delta.items.map(item => item.id))
    items = [...previous.items.filter(item => !changed.has(item.id)), ...delta.items].sort(byKindAndName)
    if (items.length !== delta.count) return null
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
    if (machine.exclusions === undefined || machine.overrides === undefined) anyOmittedTargets = true
    const { exclusions = held?.exclusions, overrides = held?.overrides } = machine
    if (!exclusions || !overrides) return null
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
      icon: machine.icon !== undefined ? machine.icon : held!.icon,
      setup: machine.setup !== undefined ? machine.setup : held!.setup,
      doctor: machine.doctor !== undefined ? machine.doctor : held!.doctor,
      modelReport: machine.modelReport !== undefined ? machine.modelReport : held!.modelReport,
      agentFiles: machine.agentFiles !== undefined ? machine.agentFiles : held!.agentFiles,
      tailscale: machine.tailscale !== undefined ? machine.tailscale : held!.tailscale,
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
