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
 * Teleproxy history from the primary, through the link this browser has with it for scope `teleproxy`. The
 * history stays on the primary, so there is nothing to read until the primary has shared its link identity
 * (`thumbprint`) and this browser is paired with it.
 */
export function useTeleproxyHistory(thumbprint: Ref<string | null | undefined>, days: Ref<7 | 30>, account: Ref<string | undefined>) {
  const link = useLinkMachines()
  const paired = computed(() => link.machines.value.filter(m => m.scopes.includes("teleproxy")))
  const machine = computed(() => paired.value.find(m => m.thumbprint === thumbprint.value) ?? null)
  const state = computed(() => !link.ready.value ? "loading" : !thumbprint.value ? "unshared" : !machine.value ? "unpaired" : machine.value.status.state === "open" ? "open" : "offline")
  const rows = ref<HistoryRow[]>([])
  const events = ref<HistoryEvent[]>([])
  const error = ref<LinkFailure | null>(null)

  let generation = 0
  async function refresh() {
    const current = ++generation
    const id = machine.value?.id
    if (!id || state.value !== "open") return
    const to = Date.now()
    const query = { account: account.value, from: to - days.value * DAY, to }
    type Cursor = { after: number, afterAccount: string }
    async function readPages(machineId: string) {
      const all: HistoryRow[] = []
      let cursor: Cursor | undefined
      do {
        const page = await link.request<{ rows: HistoryRow[], nextCursor?: Cursor }>(machineId, "teleproxy.history", { ...query, resolution: "hour", ...cursor })
        all.push(...page.result.rows)
        cursor = page.result.nextCursor
      } while (cursor && current === generation)
      return all
    }
    try {
      const [history, recent] = await Promise.all([
        readPages(id),
        link.request<{ events: HistoryEvent[] }>(id, "teleproxy.events", { account: account.value, limit: 100 }),
      ])
      if (current !== generation) return
      rows.value = history
      events.value = recent.result.events
      error.value = null
    } catch (failure) {
      if (current !== generation) return
      error.value = failure as LinkFailure
    }
  }

  onMounted(() => void link.load())
  watch([() => machine.value?.id, state, days, account], () => void refresh(), { immediate: true })
  return { state, machine, rows, events, error, refresh }
}
