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

export type WorkspacePoll = Omit<WorkspaceUpdate, "machines"> & { machines: MachineUpdate[]; inventory?: Inventory }

/**
 * The workspace after a poll that sent `have: previous.revision`, or null when the caller has to read it in full: the
 * poll left out the targets of a computer `previous` lacks (pairing a computer does not move the revision), or it left
 * out the items of another revision, which only a server from a later release does.
 */
export function applyWorkspacePoll(previous: WorkspaceDetail, update: WorkspacePoll): WorkspaceDetail | null {
  if (!update.items && update.revision !== previous.revision) return null
  const known = new Map(previous.machines.map(machine => [machine.id, machine]))
  const machines: Machine[] = []
  for (const machine of update.machines) {
    const held = known.get(machine.id)
    const { exclusions = held?.exclusions, overrides = held?.overrides } = machine
    if (!exclusions || !overrides) return null
    machines.push({ ...machine, exclusions, overrides })
  }
  return { ...update, items: update.items ?? previous.items, machines }
}
