import type { ComputerSession } from "../../shared/computer-activity"
import { mergeSessions, sessionsOf, type ActivityList } from "../utils/link-sessions"
import { answerActivity, questionPairing } from "../utils/link-activity"
import type { LinkFailure } from "./useLinkMachines"

type ReportedSession = ActivityList["sessions"][number]

const REFUSALS: Record<string, string> = {
  question_closed: "The question is already closed.",
  scope_denied: "This pairing cannot send answers. Pair this browser again with send access.",
}

function sameQuestion(a: ComputerSession["question"], b: ComputerSession["question"]) {
  if (a === b) return true
  if (!a || !b) return false
  return a.text === b.text
    && a.expiresAt === b.expiresAt
    && a.choices.length === b.choices.length
    && a.choices.every((choice, i) => choice === b.choices[i])
}

function sameSession(a: ReportedSession, b: ReportedSession) {
  return a.id === b.id
    && a.agent === b.agent
    && a.project === b.project
    && a.title === b.title
    && a.branch === b.branch
    && a.startedAt === b.startedAt
    && a.updatedAt === b.updatedAt
    && a.status === b.status
    && sameQuestion(a.question, b.question)
}

/** Ignores `checkedAt`, which moves on every read and is shown nowhere. */
function sameSessions(a: ActivityList, b: ActivityList) {
  return a.sessions.length === b.sessions.length && a.sessions.every((row, i) => sameSession(row, b.sessions[i]!))
}

/** The sessions of this workspace's computers, read live over the link pairings of this browser every 5 s. */
export function useComputerSessions(machineIds: () => string[]) {
  const { link, hosts, live, links, loaded, failures, refresh } = useLinkRead<ActivityList>("activity.list", machineIds, { every: 5000, same: sameSessions })
  const answers = computed(() => new Map(live.value.map(({ id, answer }) => [id, answer])))
  const sessions = computed<ComputerSession[]>((previous) => {
    const ids = new Set(machineIds())
    const next = mergeSessions(live.value.map(({ answer }) => sessionsOf(answer, ids)))
    if (previous && previous.length === next.length && next.every((row, i) => row.machineId === previous[i]!.machineId && sameSession(row, previous[i]!))) {
      return previous
    }
    return next
  })

  function canSend(machineId: string, id: string) {
    return !!questionPairing(hosts.value, answers.value, machineId, id)
  }

  /** Answers an agent's question through the pairing that listed it. */
  async function answer(machineId: string, id: string, reply: string) {
    const connected = hosts.value.filter(m => answers.value.get(m.id)?.computers.includes(machineId))
    if (!connected.length) throw new Error("This computer is not connected from this browser.")
    const reporters = connected.filter(m => answers.value.get(m.id)?.sessions.some(session => session.id === id && session.question))
    if (!reporters.length) throw new Error(REFUSALS.question_closed)
    const via = questionPairing(reporters, answers.value, machineId, id)
    if (!via) throw new Error(REFUSALS.scope_denied)
    try {
      await answerActivity(link.request, via, id, reply)
    } catch (error) {
      const failure = error as LinkFailure
      throw new Error(REFUSALS[failure.code.replace(/^host:/, "")] ?? failure.message)
    } finally {
      void refresh()
    }
  }

  return { sessions, links, loaded, failures, refresh, answer, canSend }
}
