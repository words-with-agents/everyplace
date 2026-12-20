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
import { refDebounced } from "@vueuse/core"
import { HISTORY_WARNING, historyAreas, type HistoryArea } from "../../../shared/history/types"
import type { HistoryPage } from "../../../server/utils/history"
import type { WorkspaceDetail } from "../Workspace.vue"
import HistoryList, { type HistoryListFilters } from "./HistoryList.vue"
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

const usage = ref<HistoryPage["usage"]>()
const nearQuota = computed(() => !!usage.value && usage.value.bytes >= usage.value.quota * HISTORY_WARNING)
</script>

<template>
  <div class="flex w-full max-w-3xl flex-col gap-6 text-sm">
    <PageHeader title="History">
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

    <HistoryList :workspace="workspace" :filters="filters" @usage="usage = $event" />
  </div>
</template>
