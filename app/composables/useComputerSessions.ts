import { mergeSessions, sessionsOf, type ActivityList } from "../utils/link-sessions"
import { answerActivity, questionPairing } from "../utils/link-activity"
import type { LinkFailure } from "./useLinkMachines"

const REFUSALS: Record<string, string> = {
  question_closed: "The question is already closed.",
  scope_denied: "This pairing cannot send answers. Pair this browser again with send access.",
}

/** The sessions of this workspace's computers, read live over the link pairings of this browser every 5 s. */
export function useComputerSessions(machineIds: () => string[]) {
  const { link, hosts, live, links, loaded, failures, refresh } = useLinkRead<ActivityList>("activity.list", machineIds, { every: 5000 })
  const answers = computed(() => new Map(live.value.map(({ id, answer }) => [id, answer])))
  const sessions = computed(() => {
    const ids = new Set(machineIds())
    return mergeSessions(live.value.map(({ answer }) => sessionsOf(answer, ids)))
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
