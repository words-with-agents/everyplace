import { mergeSessions, sessionsOf, type ActivityList } from "../utils/link-sessions"
import type { LinkFailure } from "./useLinkMachines"

const REFUSALS: Record<string, string> = {
  question_closed: "The question is already closed.",
  scope_denied: "This pairing cannot send answers. Pair this browser again with send access.",
}

/** The sessions of this workspace's computers, read live over the link pairings of this browser every 5 s. */
export function useComputerSessions(machineIds: () => string[], options: { poll?: boolean } = {}) {
  const { link, live, links, loaded, failures, refresh } = useLinkRead<ActivityList>("activity.list", machineIds, { every: 5000, poll: options.poll })
  const sessions = computed(() => {
    const ids = new Set(machineIds())
    return mergeSessions(live.value.map(({ answer }) => sessionsOf(answer, ids)))
  })

  /** Answers an agent's question through the pairing that listed it. */
  async function answer(machineId: string, id: string, reply: string) {
    const via = live.value.find(({ answer }) => answer.computers.includes(machineId))
    if (!via) throw new Error("This computer is not connected from this browser.")
    if (!link.machines.value.find(m => m.id === via.id)?.scopes.includes("send")) throw new Error(REFUSALS.scope_denied)
    try {
      await link.request(via.id, "activity.answer", { id, answer: reply })
    } catch (error) {
      const failure = error as LinkFailure
      throw new Error(REFUSALS[failure.code.replace(/^host:/, "")] ?? failure.message)
    } finally {
      void refresh()
    }
  }

  return { sessions, links, loaded, failures, refresh, answer }
}
