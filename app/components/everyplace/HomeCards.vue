<script setup lang="ts">
// One card per service. Each reads its own endpoint, so one that fails leaves the others in place.
import { jobUsage } from "../../../shared/jobs"
import { measuredQuota, remainingTime } from "../../../shared/teleproxy"
import { formatTokens, mergeUsage } from "../../../shared/usage-cost"
import type { UsageRow } from "../../../shared/usage-view"
import { deliveryFailed, type Delivery } from "../../utils/deliveries"
import type { Machine, View, WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: WorkspaceDetail; machines: Machine[]; views: readonly View[] }>()
const emit = defineEmits<{ go: [view: View]; jobs: [] }>()
const clock = useClock(30_000)
const now = computed(() => clock.value.getTime())
const ids = computed(() => new Set(props.machines.map(m => m.id)))
const api = `/api/workspaces/${props.workspace.id}` as const
const options = { server: false, deep: false } as const

const teleproxy = useLazyFetch(`${api}/teleproxy` as const, { ...options, immediate: props.views.includes("teleproxy") })
const usage = useLazyFetch<{ rows: UsageRow[] }>(`${api}/usage`, { ...options, query: { days: 7 } })
const live = useComputerJobs(() => props.machines.map(m => m.id))
// Read over link, not from an endpoint; shaped like the fetches so the card reads the same way.
const jobs = { data: computed(() => live.loaded.value ? live.reports.value : undefined), error: computed(() => undefined) }
const webhooks = useLazyFetch<{ webhooks: unknown[]; deliveries: Delivery[] }>(`${api}/webhooks`, options)
watch(clock, () => {
  for (const source of [usage, webhooks]) void source.refresh()
  if (props.views.includes("teleproxy")) void teleproxy.refresh()
})

type Bar = { height: number; tone?: "now" | "bad" }
type Card = { label: string; icon: string; open: () => void; value: string | number; of?: number; note: string; alert?: string; bars?: Bar[]; track?: boolean }
const scaled = (values: number[]): Bar[] => {
  const peak = Math.max(1, ...values)
  return values.map((value, index) => ({ height: value / peak * 100, tone: index === values.length - 1 ? "now" : undefined }))
}

function teleproxyCard() {
  const report = teleproxy.data.value?.report
  const accounts = report?.machineId === props.workspace.primaryMachineId ? report?.accounts ?? [] : []
  if (!accounts.length) return { value: "–", note: "No accounts reported" }
  if (now.value - report!.updatedAt > 600_000) return { value: "–", note: "No recent report" }
  const measured = accounts.map(account => measuredQuota(account, now.value)).filter(limit => limit !== null)
  if (!measured.length) return { value: "–", note: "No current quota data" }
  const ready = measured.filter(limit => limit.left > 0)
  const renewals = measured.filter(limit => limit.left === 0).map(limit => limit.renews ?? Infinity)
  const next = Math.min(...renewals)
  return {
    value: ready.length, of: measured.length, track: true,
    alert: measured.length < accounts.length ? `${accounts.length - measured.length} unknown` : undefined,
    note: `accounts with quota${Number.isFinite(next) ? `, next in ${remainingTime(next, now.value)}` : ""}`,
    bars: measured.map(limit => ({ height: limit.left })).sort((a, b) => b.height - a.height),
  }
}
function usageCard() {
  const rows = usage.data.value!.rows.filter(row => ids.value.has(row.machineId))
  if (!rows.length) return { value: "–", note: "No usage shared" }
  const days = mergeUsage(rows, { range: 7, now: now.value }).days.map(day => day.totalTokens)
  return { value: formatTokens(days.at(-1)!), note: "tokens today", bars: scaled(days) }
}
function jobsCard() {
  const reports = jobs.data.value!
  if (!reports.length) return { value: "–", note: "No live fleetjobs" }
  const fresh = reports.filter(r => now.value - r.reportedAt < 120_000)
  const queue = fresh.flatMap(r => r.queue)
  const running = queue.filter(job => job.startedAt != null).length
  return {
    ...fresh.length ? { value: running, note: `running, ${queue.length - running} waiting` } : { value: "–", note: "No recent report" },
    bars: scaled(jobUsage(reports, "", now.value).days.map(day => day.count)),
  }
}
const SLOT = 3 * 3_600_000
function webhooksCard() {
  const { webhooks: hooks, deliveries } = webhooks.data.value!
  if (!hooks.length) return { value: "–", note: "No webhooks yet" }
  const slots = Array.from({ length: 8 }, () => ({ count: 0, failed: 0 }))
  const recent = deliveries.filter(d => now.value - d.at < 8 * SLOT)
  for (const d of recent) {
    const slot = slots[7 - Math.max(0, Math.floor((now.value - d.at) / SLOT))]!
    slot.count++
    if (deliveryFailed(d)) slot.failed++
  }
  const failed = slots.reduce((n, slot) => n + slot.failed, 0)
  return {
    // The endpoint returns the last 50 deliveries.
    value: recent.length === 50 ? "50+" : recent.length,
    note: "in the last 24 hours", alert: failed ? `${failed} failed` : undefined,
    bars: scaled(slots.map(slot => slot.count)).map((bar, i) => slots[i]!.failed ? { ...bar, tone: "bad" as const } : bar),
  }
}
const cards = computed<Card[]>(() => ([
  { view: "teleproxy", label: "Teleproxy", icon: "i-lucide-server", source: teleproxy, read: teleproxyCard },
  { view: "usage", label: "Usage", icon: "i-mingcute-chart-line-line", source: usage, read: usageCard },
  { view: "computers", label: "Jobs", icon: "i-lucide-list-video", source: jobs, read: jobsCard },
  { view: "webhooks", label: "Webhooks", icon: "i-lucide-webhook", source: webhooks, read: webhooksCard },
] as const).filter(card => props.views.includes(card.view)).map(({ view, label, icon, source, read }) => ({
  label, icon, open: () => label === "Jobs" && live.reports.value.length ? emit("jobs") : emit("go", view),
  ...(source.data.value ? read() : { value: "–", note: source.error.value ? "Couldn’t load" : "Loading…" }),
})))
</script>

<template>
  <section class="grid grid-cols-2 gap-3 lg:auto-cols-fr lg:grid-flow-col lg:grid-cols-none" aria-label="Services">
    <button v-for="card in cards" :key="card.label" type="button" class="home-card" @click="card.open()">
      <span class="flex items-center gap-2 text-sm text-muted"><UiIcon :name="card.icon" />{{ card.label }}</span>
      <span class="min-w-0">
        <span class="block text-2xl font-semibold tracking-tight tabular-nums">{{ card.value }}<span v-if="card.of" class="text-muted">/{{ card.of }}</span></span>
        <span class="block text-xs text-muted tabular-nums">{{ card.note }}<span v-if="card.alert" class="text-action">, {{ card.alert }}</span></span>
      </span>
      <span class="home-card-bars" :data-track="card.track" aria-hidden="true">
        <i v-for="(bar, index) in card.bars" :key="index" :data-tone="bar.tone" :style="{ '--height': bar.height + '%' }" />
      </span>
    </button>
  </section>
</template>

<style scoped>
.home-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border: 1px solid var(--ui-border);
  border-radius: .75rem;
  text-align: left;
  transition: background-color 150ms ease;
}
@media (hover: hover) and (pointer: fine) {
  .home-card:hover { background: color-mix(in oklab, var(--canvas), var(--surface) 45%); }
}
.home-card-bars { display: flex; height: 28px; margin-top: auto; align-items: flex-end; gap: 4px; }
.home-card-bars i { position: relative; flex: 1; height: 100%; overflow: hidden; border-radius: 2px; }
.home-card-bars[data-track] i { background: var(--line); }
.home-card-bars i::after { content: ""; position: absolute; inset: auto 0 0; height: max(var(--height), 2px); border-radius: inherit; background: var(--quiet); }
.home-card-bars[data-track] i::after { height: var(--height); }
.home-card-bars i[data-tone="now"]::after { background: var(--ink); }
.home-card-bars i[data-tone="bad"]::after { background: var(--accent-ink); }
</style>
