import { computed, effectScope, shallowReactive, toValue, watch, type MaybeRefOrGetter } from "vue"
import { matchPrimary, type PrimaryStatus } from "../utils/link-primary"
import { useLinkMachines } from "./useLinkMachines"

export interface HistoryRead<T> { rows: T[], truncated: boolean, [key: string]: unknown }

type LinkMachines = ReturnType<typeof useLinkMachines>

interface SharedPrimaryState {
  reported: Map<string, string | null>
  asked: Map<string, symbol>
  retryFailed: () => void
  request: LinkMachines["request"]
}

const failedDiscovery = Symbol()
const sharedStates = new WeakMap<object, SharedPrimaryState>()
const closeListeners = new Set<(id: string) => void>()

/** Registers a callback fired whenever a paired connection leaves the open state. */
export function onPrimaryLinkClosed(listener: (id: string) => void): () => void {
  closeListeners.add(listener)
  return () => { closeListeners.delete(listener) }
}

function sharedStateFor(link: LinkMachines): SharedPrimaryState {
  const existing = sharedStates.get(link.machines)
  if (existing) {
    existing.request = link.request
    existing.retryFailed()
    return existing
  }
  const state: SharedPrimaryState = {
    reported: shallowReactive(new Map<string, string | null>()),
    asked: new Map<string, symbol>(),
    request: link.request,
    retryFailed() {
      for (const [id, request] of state.asked) {
        if (request === failedDiscovery) void describe(id)
      }
    },
  }
  sharedStates.set(link.machines, state)

  async function describe(id: string) {
    const request = Symbol()
    state.asked.set(id, request)
    state.reported.delete(id)
    try {
      const { result } = await state.request<{ machineId: string | null }>(id, "history.describe", {})
      if (state.asked.get(id) === request) state.reported.set(id, result.machineId)
    } catch {
      if (state.asked.get(id) !== request) return
      state.asked.set(id, failedDiscovery)
      state.reported.set(id, null)
    }
  }

  // A connection that reopens may be a different machine on the same route, so ask again.
  effectScope(true).run(() => {
    watch(() => link.machines.value.filter(machine => machine.status.state === "open").map(machine => machine.id), (open) => {
      for (const id of state.asked.keys()) {
        if (open.includes(id)) continue
        state.asked.delete(id)
        state.reported.delete(id)
        for (const listener of closeListeners) listener(id)
      }
      for (const id of open) {
        if (!state.asked.has(id)) void describe(id)
      }
    }, { immediate: true, flush: "sync" })
  })

  return state
}

/** The paired connection that is this workspace's primary computer, and reads from its local history. */
export function usePrimaryMachine(primaryMachineId: MaybeRefOrGetter<string | null | undefined>) {
  const link = useLinkMachines()
  const { reported } = sharedStateFor(link)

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
