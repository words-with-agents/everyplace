import type { Inventory } from "./connection-inventory"
import type { Item, Machine, MachineUpdate, WorkspaceUpdate } from "../server/utils/everyplace"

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
}

export type WorkspacePoll = Omit<WorkspaceUpdate, "machines"> & {
  machines: MachineUpdate[]
  inventory?: Inventory
  /** The items written after the revision the poll sent, and how many items the workspace has now. */
  delta?: { items: Item[]; count: number }
}

/** The server's order for kind and name: SQLite compares them as plain text. */
const byKindAndName = (a: Item, b: Item) => a.kind === b.kind ? Number(a.name > b.name) - Number(a.name < b.name) : Number(a.kind > b.kind) - Number(a.kind < b.kind)

/**
 * The workspace after a poll that sent `have: previous.revision`, or null when the caller has to read it in full: an item
 * was removed (the delta carries no removals, so the count differs), the poll left out the targets of a computer
 * `previous` lacks (pairing a computer does not move the revision), or it left out the items of another revision in a
 * way this build does not know.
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
  const known = new Map(previous.machines.map(machine => [machine.id, machine]))
  const machines: Machine[] = []
  for (const machine of update.machines) {
    const held = known.get(machine.id)
    const { exclusions = held?.exclusions, overrides = held?.overrides } = machine
    if (!exclusions || !overrides) return null
    machines.push({ ...machine, exclusions, overrides })
  }
  return { ...rest, items, machines }
}
