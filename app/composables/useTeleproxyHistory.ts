import type { LinkFailure } from "./useLinkMachines"
import { usePrimaryMachine } from "./usePrimaryMachine"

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

export function useTeleproxyHistory(primaryMachineId: Ref<string | null | undefined>, days: Ref<7 | 30>, account: Ref<string | undefined>) {
  const { status: state, linkId, read, load } = usePrimaryMachine(primaryMachineId)
  const rows = shallowRef<HistoryRow[]>([])
  const events = shallowRef<HistoryEvent[]>([])
  const error = ref<LinkFailure | null>(null)

  let generation = 0
  async function refresh() {
    const current = ++generation
    rows.value = []
    events.value = []
    error.value = null
    if (state.value !== "ready") return
    const to = Date.now()
    const query = { account: account.value, from: to - days.value * DAY, to }
    // Daily closing balances hide same-day changes in the single-account reset chart.
    const resolution = !query.account && days.value >= 30 ? "day" : "hour"
    type Cursor = { after: number, afterAccount: string }
    async function readPages() {
      const all: HistoryRow[] = []
      let cursor: Cursor | undefined
      do {
        const page = await read<HistoryRow>("teleproxy.history", { ...query, resolution, ...cursor })
        all.push(...page.rows)
        cursor = page.nextCursor as Cursor | undefined
      } while (cursor && current === generation)
      return all
    }
    try {
      const [history, recent] = await Promise.all([
        readPages(),
        read<HistoryEvent>("teleproxy.events", { account: account.value, limit: 100 }),
      ])
      if (current !== generation) return
      rows.value = history
      events.value = recent.rows
      error.value = null
    } catch (failure) {
      if (current !== generation) return
      error.value = failure as LinkFailure
    }
  }

  onMounted(() => void load())
  watch([primaryMachineId, linkId, state, days, account], () => void refresh(), { immediate: true })
  return { state, rows, events, error, refresh }
}
