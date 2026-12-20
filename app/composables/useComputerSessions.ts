import { useDocumentVisibility, useIntervalFn, useLocalStorage } from "@vueuse/core"
import type { ComputerSession } from "../../shared/computer-activity"
import { computerLinks, mergeSessions, sessionsOf, type ActivityList } from "../utils/link-sessions"
import { answerActivity, listActivity, questionPairing } from "../utils/link-activity"
import type { LinkFailure } from "./useLinkMachines"

const answers = shallowReactive(new Map<string, ActivityList>())

const REFUSALS: Record<string, string> = {
  question_closed: "The question is already closed.",
  scope_denied: "This pairing cannot send answers. Pair this browser again with send access.",
}

/**
 * The sessions of this workspace's computers, read live over the link pairings of this browser
 * and listed again every 5 s while the page is visible. Nothing is kept on the server.
 */
export function useComputerSessions(machineIds: () => string[]) {
  const link = useLinkMachines()
  // Which computers each pairing answered for, so a closed connection still says whose it is.
  const paired = useLocalStorage<Record<string, string[]>>("everyplace:link-computers", {})
  const loaded = ref(false)
  const failures = ref<LinkFailure[]>([])
  let busy = false

  const ids = computed(() => new Set(machineIds()))
  const hosts = computed(() => link.machines.value.filter(m => m.status.state === "open" && m.scopes.includes("read")))
  const openIds = computed(() => hosts.value.map(m => m.id))
  const sessions = computed<ComputerSession[]>(() => mergeSessions(openIds.value.flatMap((id) => {
    const answer = answers.get(id)
    return answer ? [sessionsOf(answer, ids.value)] : []
  })))
  const links = computed(() => computerLinks(machineIds(), link.machines.value.map(m => ({
    computers: answers.get(m.id)?.computers ?? paired.value[m.id] ?? [],
    open: m.status.state === "open" && answers.has(m.id),
  }))))

  async function refresh() {
    if (busy || !link.ready.value) return
    busy = true
    const errors: LinkFailure[] = []
    await listActivity(link.request, hosts.value, ({ id, result, error }) => {
      if (result) {
        answers.set(id, result)
        paired.value = { ...paired.value, [id]: result.computers }
      } else {
        answers.delete(id)
        errors.push(error as LinkFailure)
      }
    })
    failures.value = errors
    loaded.value = true
    busy = false
  }

  function canSend(machineId: string, id: string) {
    return !!questionPairing(hosts.value, answers, machineId, id)
  }

  /** Answers an agent's question through the pairing that listed it. */
  async function answer(machineId: string, id: string, reply: string) {
    const connected = link.machines.value.filter(m => m.status.state === "open" && answers.get(m.id)?.computers.includes(machineId))
    if (!connected.length) throw new Error("This computer is not connected from this browser.")
    const reporters = connected.filter(m => answers.get(m.id)?.sessions.some(session => session.id === id && session.question))
    if (!reporters.length) throw new Error(REFUSALS.question_closed)
    const via = questionPairing(reporters, answers, machineId, id)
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

  onMounted(() => void link.load())
  // Every successful request updates lastAnsweredAt. Only changes in open IDs need a new list.
  watch([link.ready, () => JSON.stringify(openIds.value)], () => void refresh(), { immediate: true })
  const visibility = useDocumentVisibility()
  useIntervalFn(() => { if (visibility.value === "visible") void refresh() }, 5000)
  watch(visibility, () => { if (visibility.value === "visible") void refresh() })

  return { sessions, links, loaded: computed(() => loaded.value || sessions.value.length > 0), failures, refresh, answer, canSend }
}
