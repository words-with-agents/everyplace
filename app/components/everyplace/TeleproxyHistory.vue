<script setup lang="ts">
import { LineChart } from "vite-hub/ui"
import type { ProxyAccount } from "../../../shared/teleproxy-quota"
import type { HistoryEvent } from "../../composables/useTeleproxyHistory"

const props = defineProps<{ accounts: ProxyAccount[]; account?: string; primaryMachineId?: string | null; primary?: string }>()
const days = ref<7 | 30>(7)
const { state, rows, events, error } = useTeleproxyHistory(computed(() => props.primaryMachineId), days, computed(() => props.account))
const names = computed(() => new Map(props.accounts.map(a => [a.id, a.name])))
const format = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })

const percent = (value: number) => `${Math.round(value)}%`
const ticks = computed(() => {
  const step = days.value === 7 ? 1 : 5
  const today = new Date().setHours(0, 0, 0, 0)
  let from = Infinity
  for (const row of rows.value) {
    if (row.at < from) from = row.at
  }
  return Array.from({ length: Math.floor(days.value / step) }, (_, i) => today - i * step * 86_400_000)
    .filter(x => x >= from).map(x => ({ x, label: day.format(x) }))
})
const series = computed(() => Array.from(Map.groupBy(rows.value.filter(r => (r.week ?? r.limit) !== null), r => r.account), ([id, list], i) => {
  const hue = (35 + i * 137.5) % 360
  return {
    id, label: names.value.get(id) ?? id.slice(0, 8), points: list.map(r => ({ x: r.at, y: r.week ?? r.limit })),
    color: `light-dark(oklch(0.55 0.13 ${hue}), oklch(0.74 0.12 ${hue}))`,
  }
}))

/** Resets left over the period as steps, for one account. Empty when the account never had any. */
const balance = computed(() => {
  if (!props.account) return null
  const list = rows.value.filter(r => r.credits !== null)
  if (!list.some(r => r.credits)) return null
  const label = `${list.at(-1)!.creditKind ?? "Reset"} resets left`
  return { id: "resets", label, points: list.flatMap((r, i) => [...i ? [{ x: r.at, y: list[i - 1]!.credits }] : [], { x: r.at, y: r.credits }]) }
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
      <div v-if="state === 'ready'" class="everyplace-segment">
        <button v-for="n in ([7, 30] as const)" :key="n" :aria-pressed="days === n" @click="days = n">{{ n }} days</button>
      </div>
    </div>
    <p v-if="state === 'no-primary'" class="text-muted">Choose a primary computer to read its history.</p>
    <p v-else-if="state === 'connecting'" class="text-muted">Waiting for {{ primary ?? 'the primary' }}. Check that it’s online and running <code>everyplace link serve</code>.</p>
    <template v-else-if="state === 'not-paired' || state === 'wrong-machine'">
      <p>To read history from {{ primary ?? 'the primary' }}, run <code>everyplace link serve</code> there. Then run <code>everyplace link pair</code> and open the link in this browser.</p>
    </template>
    <p v-else-if="error" class="text-warning" role="alert">{{ error.message }}</p>
    <template v-else>
      <p v-if="!rows.length" class="text-muted">Nothing recorded for this period yet. The primary saves one reading per hour.</p>
      <template v-else>
        <LineChart v-if="series.length" label="Weekly quota left" :series="series" :ticks="ticks" :max="100" :legend="series.length > 1" :format="percent" :format-x="x => format.format(x)" />
        <template v-if="balance">
          <h3 class="font-medium">{{ balance.label }}</h3>
          <LineChart :label="balance.label" :series="[balance]" :ticks="ticks" :format-x="x => format.format(x)" style="height: 7rem" />
        </template>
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
