import { useLinkMachines, type LinkFailure } from "./useLinkMachines"

export interface HistoryRow {
  account: string
  at: number
  session: number | null
  week: number | null
  limit: number | null
  credits: number | null
  creditKind: string | null
}

export interface HistoryEvent {
  id: number
  at: number
  account: string
  kind: "credit_granted" | "credit_spent" | "credit_expired" | "window_reset" | "state_changed" | "plan_changed"
  window: "session" | "week" | null
  delta: number | null
  creditKind: string | null
  expiresAt: number | null
  source: "everyplace" | "observed"
}

const DAY = 86_400_000

/**
 * Teleproxy history from a computer this browser is paired with for scope `teleproxy`. The history stays on
 * that computer, so there is nothing to read when none is paired or it is offline.
 */
export function useTeleproxyHistory(days: Ref<7 | 30>, account: Ref<string | undefined>) {
  const link = useLinkMachines()
  const machine = computed(() => {
    const paired = link.machines.value.filter(m => m.scopes.includes("teleproxy"))
    return paired.find(m => m.id === link.selectedId.value) ?? paired[0] ?? null
  })
  const state = computed(() => !link.ready.value ? "loading" : !machine.value ? "unpaired" : machine.value.status.state === "open" ? "open" : "offline")
  const rows = ref<HistoryRow[]>([])
  const events = ref<HistoryEvent[]>([])
  const error = ref<LinkFailure | null>(null)

  async function refresh() {
    const id = machine.value?.id
    if (!id || state.value !== "open") return
    const to = Date.now()
    const query = { account: account.value, from: to - days.value * DAY, to }
    try {
      const [history, recent] = await Promise.all([
        link.request<{ rows: HistoryRow[] }>(id, "teleproxy.history", { ...query, resolution: "hour" }),
        link.request<{ events: HistoryEvent[] }>(id, "teleproxy.events", { account: account.value, limit: 100 }),
      ])
      rows.value = history.result.rows
      events.value = recent.result.events
      error.value = null
    } catch (failure) {
      error.value = failure as LinkFailure
    }
  }

  onMounted(() => void link.load())
  watch([() => machine.value?.id, state, days, account], () => void refresh(), { immediate: true })
  return { state, machine, rows, events, error, refresh }
}
