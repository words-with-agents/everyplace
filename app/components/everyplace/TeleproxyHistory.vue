<script setup lang="ts">
import { useTimeAgo } from "@vueuse/core"
import type { ProxyAccount } from "../../../shared/teleproxy"
import type { HistoryEvent } from "../../composables/useTeleproxyHistory"

const props = defineProps<{ accounts: ProxyAccount[]; account?: string; thumbprint?: string | null; primary?: string }>()
const days = ref<7 | 30>(7)
const { state, machine, rows, events, error } = useTeleproxyHistory(computed(() => props.thumbprint), days, computed(() => props.account))
const seen = useTimeAgo(() => machine.value?.lastAnsweredAt ?? 0)
const names = computed(() => new Map(props.accounts.map(a => [a.id, a.name])))
const format = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })

const series = computed(() => {
  const by = new Map<string, typeof rows.value>()
  for (const row of rows.value) by.set(row.account, [...by.get(row.account) ?? [], row])
  const end = Date.now()
  const start = end - days.value * 86_400_000
  return Array.from(by, ([id, list]) => ({
    id, name: names.value.get(id) ?? id.slice(0, 8),
    points: list.filter(r => (r.week ?? r.limit) !== null).map(r => `${((r.at - start) / (end - start) * 100).toFixed(2)},${(100 - (r.week ?? r.limit)!).toFixed(1)}`).join(" "),
  })).filter(line => line.points)
})

function describe(e: HistoryEvent) {
  const kind = e.creditKind ?? "reset"
  const how = e.source === "everyplace" ? "via Everyplace" : "seen on a check"
  if (e.kind === "credit_spent") return `${kind} reset spent · ${how}`
  if (e.kind === "credit_granted") return `+1 ${kind} reset${e.expiresAt ? `, expires ${day.format(e.expiresAt)}` : ""}`
  if (e.kind === "credit_expired") return `${kind} reset expired`
  if (e.kind === "window_reset") return `${e.window === "week" ? "Weekly" : "5-hour"} limit reset early (+${Math.round(e.delta ?? 0)}%)`
  return e.kind === "plan_changed" ? "Plan changed" : "Sign-in state changed"
}
</script>

<template>
  <section class="space-y-4 text-sm tabular-nums">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="font-medium">History</h2>
      <div v-if="state === 'open'" class="everyplace-segment">
        <button v-for="n in ([7, 30] as const)" :key="n" :aria-pressed="days === n" @click="days = n">{{ n }} days</button>
      </div>
    </div>
    <p v-if="state === 'loading'" class="text-muted">Looking for the primary…</p>
    <template v-else-if="state === 'unshared'">
      <p class="text-muted">History is stored on {{ primary ?? 'the primary' }}, not on everyplace.dev.</p>
      <p>Run <code>everyplace link serve</code> there once, then share quotas again.</p>
    </template>
    <template v-else-if="state === 'unpaired'">
      <p class="text-muted">History is stored on {{ primary ?? 'the primary' }}, not on everyplace.dev. Pair this browser with it to read it.</p>
      <p>Run <code>everyplace link pair --teleproxy</code> on {{ primary ?? 'the primary' }} and open the link in this browser.</p>
    </template>
    <p v-else-if="state === 'offline'" class="text-muted">History lives on {{ machine?.label }}, which isn't answering. Last seen {{ machine?.lastAnsweredAt ? seen : 'never' }}.</p>
    <p v-else-if="error" class="text-warning" role="alert">{{ error.message }}</p>
    <template v-else>
      <p v-if="!rows.length" class="text-muted">Nothing recorded for this period yet. The primary saves one reading per hour.</p>
      <template v-else>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" class="h-40 w-full border-b border-default" role="img" aria-label="Weekly quota left over time">
          <polyline v-for="line in series" :key="line.id" :points="line.points" fill="none" stroke="currentColor" stroke-width="1" vector-effect="non-scaling-stroke" class="text-quiet"><title>{{ line.name }}</title></polyline>
        </svg>
        <p class="text-xs text-muted">Weekly quota left, one line per account. Full is at the top.</p>
      </template>
      <h3 class="pt-2 font-medium">Events</h3>
      <p v-if="!events.length" class="text-muted">No resets granted, spent or expired yet.</p>
      <ul v-else class="divide-y divide-default">
        <li v-for="e in events" :key="e.id" class="flex flex-wrap items-baseline gap-x-3 py-2">
          <span>{{ describe(e) }}</span>
          <span v-if="!account" class="text-muted">{{ names.get(e.account) ?? e.account.slice(0, 8) }}</span>
          <time class="ml-auto text-xs text-muted" :datetime="new Date(e.at).toISOString()">{{ format.format(e.at) }}</time>
        </li>
      </ul>
    </template>
  </section>
</template>
