import type { Inventory } from "./connection-inventory"
import type { Item, Machine, WorkspaceUpdate } from "../server/utils/everyplace"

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
