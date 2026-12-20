import type { ComputerSession } from "../../shared/computer-activity"

/** What a computer answers to `activity.list` over the link. */
export interface ActivityList {
  computers: string[]
  sessions: Omit<ComputerSession, "machineId">[]
  checkedAt: number
}

/** `live` is read now, `offline` is paired here but not connected, `unpaired` has no pairing in this browser. */
export type ComputerLink = "live" | "offline" | "unpaired"

/** The sessions of one answer, once for each of this workspace's computers it is paired as. */
export function sessionsOf(list: ActivityList, workspaceMachineIds: ReadonlySet<string>): ComputerSession[] {
  return list.computers
    .filter(id => workspaceMachineIds.has(id))
    .flatMap(machineId => list.sessions.map(session => ({ ...session, machineId })))
}

/** Rows from every open connection in one list; a session two connections both report keeps its newest row. */
export function mergeSessions(parts: readonly ComputerSession[][]): ComputerSession[] {
  const merged = new Map<string, ComputerSession>()
  for (const session of parts.flat()) {
    const key = `${session.machineId}:${session.id}`
    const known = merged.get(key)
    if (!known || session.updatedAt > known.updatedAt) merged.set(key, session)
  }
  return [...merged.values()]
}

/** How each workspace computer is reached: `connections` lists the computers each pairing answered for and whether it is open. */
export function computerLinks(machineIds: readonly string[], connections: readonly { computers: readonly string[], open: boolean }[]) {
  return new Map<string, ComputerLink>(machineIds.map((id) => {
    const reaching = connections.filter(connection => connection.computers.includes(id))
    return [id, reaching.some(connection => connection.open) ? "live" : reaching.length ? "offline" : "unpaired"]
  }))
}
