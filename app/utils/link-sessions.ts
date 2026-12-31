import type { ComputerSession } from "../../shared/computer-activity"
import type { MachineJobs } from "../../shared/jobs"

/** Every link read answers with the Everyplace machine ids the computer is paired as. */
export interface LinkAnswer { computers: string[] }

/** What a computer answers to `activity.list` over the link. */
export interface ActivityList extends LinkAnswer {
  sessions: Omit<ComputerSession, "machineId">[]
  checkedAt: number
}

/** What a computer answers to `jobs.report`; `report` is null without fleetjobs. */
export interface JobsAnswer extends LinkAnswer {
  report: Omit<MachineJobs, "machineId"> | null
}

/** One automatic action as `actions.list` returns it: no detail, and the subject hashed with the pairing key. */
export interface ComputerAction {
  machineId: string; id: string; at: number; kind: string; actor: string; subjectKind: string; subject: string
  outcome: string; cause?: string; parentId?: string; project?: string
}

/** What a computer answers to `actions.list`, newest first; `more` says older actions are left. */
export interface ActionsAnswer extends LinkAnswer {
  actions: Omit<ComputerAction, "machineId">[]
  more: boolean
  checkedAt: number
}

/** `live` is read now, `offline` is paired here but not connected, `unpaired` has no pairing in this browser. */
export type ComputerLink = "live" | "offline" | "unpaired"

/** The rows of one answer, once for each of this workspace's computers it is paired as. */
function forComputers<T>(answer: LinkAnswer, workspaceMachineIds: ReadonlySet<string>, rows: (machineId: string) => T[]) {
  return answer.computers.filter(id => workspaceMachineIds.has(id)).flatMap(rows)
}

/** Rows from every open connection in one list; a row two connections both report keeps its newest copy. */
function mergeNewest<T>(parts: readonly T[][], key: (row: T) => string, time: (row: T) => number) {
  const merged = new Map<string, T>()
  for (const row of parts.flat()) {
    const known = merged.get(key(row))
    if (!known || time(row) > time(known)) merged.set(key(row), row)
  }
  return [...merged.values()]
}

export const sessionsOf = (list: ActivityList, ids: ReadonlySet<string>): ComputerSession[] =>
  forComputers(list, ids, machineId => list.sessions.map(session => ({ ...session, machineId })))

export const mergeSessions = (parts: readonly ComputerSession[][]) =>
  mergeNewest(parts, session => `${session.machineId}:${session.id}`, session => session.updatedAt)

export const jobsOf = ({ report, ...answer }: JobsAnswer, ids: ReadonlySet<string>): MachineJobs[] =>
  report ? forComputers(answer, ids, machineId => [{ ...report, machineId }]) : []

export const mergeJobs = (parts: readonly MachineJobs[][]) => mergeNewest(parts, report => report.machineId, report => report.reportedAt)

export const actionsOf = (answer: ActionsAnswer, ids: ReadonlySet<string>): ComputerAction[] =>
  forComputers(answer, ids, machineId => answer.actions.map(action => ({ ...action, machineId })))

/** Every computer's actions in one list, newest first. */
export const mergeActions = (parts: readonly ComputerAction[][]) =>
  mergeNewest(parts, action => `${action.machineId}:${action.id}`, () => 0)
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))

type ReportedAction = ActionsAnswer["actions"][number]

export const sameAction = (a: ReportedAction, b: ReportedAction) =>
  a.id === b.id
  && a.at === b.at
  && a.kind === b.kind
  && a.actor === b.actor
  && a.subjectKind === b.subjectKind
  && a.subject === b.subject
  && a.outcome === b.outcome
  && a.cause === b.cause
  && a.parentId === b.parentId
  && a.project === b.project

/** Ignores `checkedAt`, which moves on every read and is shown nowhere. */
export const sameActions = (a: ActionsAnswer, b: ActionsAnswer) =>
  a.more === b.more && a.actions.length === b.actions.length && a.actions.every((row, i) => sameAction(row, b.actions[i]!))

/** How each workspace computer is reached: `connections` lists the computers each pairing answered for and whether it is open. */
export function computerLinks(machineIds: readonly string[], connections: readonly { computers: readonly string[], open: boolean }[]) {
  const result = new Map<string, ComputerLink>()
  for (let i = 0; i < machineIds.length; i++) result.set(machineIds[i]!, "unpaired")
  if (!result.size) return result
  for (let i = 0; i < connections.length; i++) {
    const { computers, open } = connections[i]!
    for (let j = 0; j < computers.length; j++) {
      const id = computers[j]!
      const state = result.get(id)
      if (state === undefined) continue
      if (open) result.set(id, "live")
      else if (state === "unpaired") result.set(id, "offline")
    }
  }
  return result
}
