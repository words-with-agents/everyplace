import { matchPrimary, type PrimaryStatus } from "../utils/link-primary"
import { useLinkMachines } from "./useLinkMachines"

export interface HistoryRead<T> { rows: T[], truncated: boolean, [key: string]: unknown }

/** The paired connection that is this workspace's primary computer, and reads from its local history. */
export function usePrimaryMachine(primaryMachineId: MaybeRefOrGetter<string | null | undefined>) {
  const link = useLinkMachines()
  const reported = shallowReactive(new Map<string, string | null>())
  const asked = new Map<string, symbol>()

  async function describe(id: string) {
    if (asked.has(id)) return
    const request = Symbol()
    asked.set(id, request)
    try {
      const { result } = await link.request<{ machineId: string | null }>(id, "history.describe", {})
      if (asked.get(id) === request) reported.set(id, result.machineId)
    } catch {
      if (asked.get(id) === request) reported.set(id, null)
    }
  }

  // A connection that reopens may be a different machine on the same route, so ask again.
  watch(() => link.machines.value.filter(machine => machine.status.state === "open").map(machine => machine.id), (open) => {
    for (const id of asked.keys()) {
      if (open.includes(id)) continue
      asked.delete(id)
      reported.delete(id)
    }
    for (const id of open) void describe(id)
  }, { immediate: true, flush: "sync" })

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
