<script lang="ts">
const AREAS: Record<HistoryArea, string> = {
  config: "Config", skills: "Skills", computers: "Computers", teleproxy: "Teleproxy", tasks: "Tasks", access: "Access",
}
const ACTORS = { "": "Anyone", owner: "You", agent: "Agents", machine: "Computers", system: "Everyplace" } as const
const SIZE = new Intl.NumberFormat("en", { maximumFractionDigits: 1 })

function size(bytes: number) {
  const units = ["B", "KB", "MB", "GB"] as const
  const unit = Math.min(units.length - 1, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)))
  return `${SIZE.format(bytes / 1024 ** unit)} ${units[unit]}`
}
</script>

<script setup lang="ts">
import { refDebounced, useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import { HISTORY_WARNING, historyAreas, type HistoryArea } from "../../../shared/history/types"
import type { HistoryPage } from "../../../server/utils/history"
import type { WorkspaceDetail } from "../Workspace.vue"
import HistoryList, { type HistoryListFilters } from "./HistoryList.vue"
import ComputerScope from "./ComputerScope.vue"
import PageHeader from "./PageHeader.vue"

defineEmits<{ sessions: [] }>()
const props = defineProps<{ workspace: WorkspaceDetail; teleproxy: boolean }>()

const areas = historyAreas.filter(area => area !== "teleproxy" || props.teleproxy)
const area = ref<HistoryArea | "">("")
const actor = ref<keyof typeof ACTORS>("")
const from = ref("")
const to = ref("")
const search = ref("")
const q = refDebounced(search, 300)
const scope = useComputerScope()

// Dates are picked in local time: from the start of the first day to the end of the last.
const day = (value: string, end: boolean) => value ? new Date(`${value}T00:00`).getTime() + (end ? 86_400_000 - 1 : 0) : undefined
const filters = computed<HistoryListFilters>(() => ({
  area: area.value || undefined,
  actor: actor.value || undefined,
  machineId: scope.value || undefined,
  from: day(from.value, false),
  to: day(to.value, true),
  q: q.value.trim() || undefined,
}))

const HISTORY_POLL_MS = 30_000
const history = useTemplateRef<InstanceType<typeof HistoryList>>("history")
const paused = ref(false)
const live = computed(() => !paused.value && !history.value?.paged && !to.value)
const visibility = useDocumentVisibility()
const canPoll = computed(() => visibility.value === "visible" && live.value)
let lastRefreshAt = Date.now()
watch(filters, () => { lastRefreshAt = Date.now() })
function pollHistory() {
  if (!canPoll.value || !history.value || history.value.status === "pending") return
  lastRefreshAt = Date.now()
  void history.value.refresh()
}
const poll = useIntervalFn(pollHistory, HISTORY_POLL_MS, { immediate: false })
watch(canPoll, (active) => {
  if (active && !import.meta.server) poll.resume()
  else poll.pause()
}, { immediate: true })
watch(visibility, (state, prev) => {
  if (state === "visible" && prev === "hidden" && live.value && Date.now() - lastRefreshAt >= HISTORY_POLL_MS) {
    pollHistory()
  }
})
const entries = computed(() => history.value?.entries ?? [])
const histogram = computed(() => {
  const rows = entries.value
  const start = rows.reduce((min, row) => Math.min(row.at, min), rows[0]?.at ?? 0)
  const end = rows.reduce((max, row) => Math.max(row.at, max), start)
  const interval = Math.ceil((end - start + 1) / 48)
  const bins = Array.from({ length: Math.floor((end - start) / interval) + 1 }, (_, index) => ({ at: start + index * interval, count: 0 }))
  for (const row of rows) bins[Math.floor((row.at - start) / interval)]!.count++
  return { bins, peak: Math.max(...bins.map(bin => bin.count)), start, end }
})
const format = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })
const usage = ref<HistoryPage["usage"]>()
const nearQuota = computed(() => !!usage.value && usage.value.bytes >= usage.value.quota * HISTORY_WARNING)
</script>

<template>
  <div class="flex w-full max-w-6xl flex-col gap-6 text-sm">
    <PageHeader title="Logs">
      <ComputerScope v-if="workspace.machines.length" :workspace="workspace" />
      <UiButton v-if="!history?.paged && !to" variant="ghost" size="sm" :icon="paused ? 'i-lucide-play' : 'i-lucide-pause'" :label="paused ? 'Resume' : 'Live'" :aria-label="paused ? 'Resume updates' : 'Pause live updates'" @click="paused = !paused" />
      <p v-if="usage" class="text-xs tabular-nums" :class="nearQuota ? 'font-medium text-highlighted' : 'text-muted'">
        {{ size(usage.bytes) }} of {{ size(usage.quota) }}
      </p>
    </PageHeader>
    <p v-if="nearQuota" role="status" class="text-sm">
      History is close to its limit. Request counts stop being recorded at {{ size(usage!.quota) }}. Changes to your setup keep being recorded.
    </p>

    <div class="flex flex-col gap-3">
      <div class="flex flex-wrap gap-1.5" role="group" aria-label="Area">
        <button
          v-for="name in ['', ...areas] as const" :key="name" type="button" :aria-pressed="area === name"
          class="rounded-full border border-default px-2.5 py-1 text-xs font-medium text-muted aria-pressed:border-transparent aria-pressed:bg-inverted aria-pressed:text-inverted"
          @click="area = name"
        >{{ name ? AREAS[name] : "All" }}</button>
        <UiButton label="Live sessions" size="xs" variant="link" @click="$emit('sessions')" />
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <UiInput v-model="search" size="sm" icon="i-lucide-search" placeholder="Search by name" aria-label="Search by name" class="w-48" />
        <select v-model="actor" aria-label="Who" class="h-7 rounded-md border border-default bg-default px-2 text-xs">
          <option v-for="(label, value) in ACTORS" :key="value" :value="value">{{ label }}</option>
        </select>
        <label class="flex items-center gap-1.5 text-xs text-muted">From <input v-model="from" type="date" class="h-7 rounded-md border border-default bg-default px-2 text-xs text-default"></label>
        <label class="flex items-center gap-1.5 text-xs text-muted">To <input v-model="to" type="date" class="h-7 rounded-md border border-default bg-default px-2 text-xs text-default"></label>
      </div>
    </div>

    <section v-if="entries.length" class="space-y-2 text-xs text-muted tabular-nums">
      <p>{{ entries.length }} events loaded</p>
      <div class="flex h-16 items-end gap-0.5">
        <span v-for="bar in histogram.bins" :key="bar.at" class="min-h-px flex-1 bg-inverted/65"
          :style="{ height: bar.count / histogram.peak * 100 + '%' }" :title="format.format(bar.at) + ' · ' + bar.count + ' events'" />
      </div>
      <div class="flex justify-between"><span>{{ format.format(histogram.start) }}</span><span>{{ format.format(histogram.end) }}</span></div>
    </section>
    <HistoryList ref="history" compact class="font-mono" :workspace="workspace" :filters="filters" @usage="usage = $event" />
  </div>
</template>
