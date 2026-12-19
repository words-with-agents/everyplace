import { matchPrimary, type PrimaryStatus } from "../utils/link-primary"
import { useLinkMachines } from "./useLinkMachines"

const reported = shallowReactive(new Map<string, string | null>())
const asked = new Set<string>()

export interface HistoryRead<T> { rows: T[], truncated: boolean, [key: string]: unknown }

/** The paired connection that is this workspace's primary computer, and reads from its local history. */
export function usePrimaryMachine(primaryMachineId: MaybeRefOrGetter<string | null | undefined>) {
  const link = useLinkMachines()

  async function describe(id: string) {
    if (asked.has(id)) return
    asked.add(id)
    try {
      const { result } = await link.request<{ machineId: string | null }>(id, "history.describe", {})
      reported.set(id, result.machineId)
    } catch {
      reported.set(id, null)
    }
  }

  // A connection that reopens may be a different machine on the same route, so ask again.
  watch(() => link.machines.value.map(machine => `${machine.id}:${machine.status.state}`), () => {
    for (const machine of link.machines.value) {
      if (machine.status.state === "open") void describe(machine.id)
      else asked.delete(machine.id)
    }
  }, { immediate: true })

  const match = computed(() => matchPrimary(toValue(primaryMachineId), link.ready.value, link.machines.value.map(machine => ({
    id: machine.id, open: machine.status.state === "open", reported: reported.get(machine.id),
  }))))
  const status = computed<PrimaryStatus>(() => match.value.status)

  async function read<T = unknown>(reader: string, params: Record<string, unknown> = {}) {
    const id = match.value.linkId
    if (!id) throw new Error(`The primary computer is not reachable (${status.value}).`)
    return (await link.request<HistoryRead<T>>(id, "history.read", { ...params, reader })).result
  }

  return { status, linkId: computed(() => match.value.linkId), read, load: link.load }
}
