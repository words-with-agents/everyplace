<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import type { ComputerSession } from "../../../shared/computer-activity"
import type { Machine } from "../Workspace.vue"
import { bytes, online } from "../../utils/computer"
import ComputerGauge from "./ComputerGauge.vue"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ machines: Machine[]; sessions: ComputerSession[] }>()
defineEmits<{ machine: [id: string] }>()
const now = useClock(15_000)
const metrics = { memoryFree: "Free RAM", diskFree: "Free disk" }
const pressures = { normal: "Normal", warning: "Warning", critical: "Critical" }
const chart = ref(false)
const sort = ref<keyof typeof metrics>("memoryFree")
const runningByMachine = computed(() => {
  const counts = new Map<string, number>()
  for (const session of props.sessions) {
    const running = counts.get(session.machineId) ?? 0
    counts.set(session.machineId, running + (session.status === "running" ? 1 : 0))
  }
  return counts
})
const rows = computed(() => props.machines.map(machine => ({
  machine,
  online: online(machine, now.value),
  running: runningByMachine.value.get(machine.id) ?? null,
  pressure: machine.setup?.memoryPressure,
})).sort((a, b) => (b.machine[sort.value] ?? -1) - (a.machine[sort.value] ?? -1)))
const best = computed(() => rows.value.find(r => r.online && r.machine[sort.value])?.machine.id)
const top = (id: string, key: keyof typeof metrics) => sort.value === key && best.value === id
</script>

<template>
  <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
    <h1 class="computer-heading">Capacity</h1>
    <div class="everyplace-segment" role="group" aria-label="Capacity display">
      <button type="button" :aria-pressed="!chart" @click="chart = false">Table</button>
      <button type="button" :aria-pressed="chart" @click="chart = true">Chart</button>
    </div>
  </div>
  <p class="mb-6 text-sm text-muted">Compare free memory and disk space before starting another agent.</p>
  <div v-if="chart" class="grid grid-cols-2 gap-3 @2xl:grid-cols-4">
    <button v-for="{ machine, running } in rows" :key="machine.id" type="button" class="flex min-w-0 flex-col items-center gap-2 rounded-xl border border-default p-3 text-xs tabular-nums hover:bg-muted" @click="$emit('machine', machine.id)">
      <ComputerGauge name="Memory" :free="machine.memoryFree" :total="machine.setup?.memoryTotal" />
      <span class="flex max-w-full items-center gap-2 text-sm font-medium"><ComputerDevice :icon="machine.icon" class="w-9 shrink-0" /><span class="truncate">{{ machine.name }}</span></span>
      <span class="text-muted">{{ bytes(machine.memoryFree) }} free · {{ machine.setup?.cores ?? '–' }} cores · {{ running ?? '–' }} running</span>
    </button>
  </div>
  <template v-else>
    <div class="capacity border-b border-default text-xs whitespace-nowrap text-muted">
      <span class="text-left">Computer</span>
      <span class="cores">Cores</span>
      <span>Running</span>
      <button type="button" class="text-right" :aria-pressed="sort === 'memoryFree'" @click="sort = 'memoryFree'">
        <span v-if="sort === 'memoryFree'" aria-hidden="true">↓ </span>{{ metrics.memoryFree }}
      </button>
      <span>Memory</span>
      <button type="button" class="text-right" :aria-pressed="sort === 'diskFree'" @click="sort = 'diskFree'">
        <span v-if="sort === 'diskFree'" aria-hidden="true">↓ </span>{{ metrics.diskFree }}
      </button>
    </div>
    <div class="divide-y divide-default">
      <button
        v-for="{ machine, online, running, pressure } in rows" :key="machine.id" type="button"
        class="capacity text-sm tabular-nums hover:bg-muted" @click="$emit('machine', machine.id)"
      >
        <span class="flex min-w-0 items-center gap-2 text-left">
          <ComputerDevice :icon="machine.icon" class="w-9 shrink-0" />
          <span class="min-w-0 truncate font-medium">{{ machine.name }}<small v-if="!online" class="block truncate text-xs font-normal text-muted">Seen {{ formatTimeAgo(new Date(machine.lastSeen), {}, now) }}</small></span>
        </span>
        <span class="cores">{{ machine.setup?.cores ?? "–" }}</span>
        <span>{{ running ?? "–" }}</span>
        <span :class="top(machine.id, 'memoryFree') && 'font-medium text-highlighted'">
          {{ bytes(machine.memoryFree) }}<span v-if="top(machine.id, 'memoryFree')" class="sr-only">, the most among online computers</span>
        </span>
        <span v-if="pressure" class="inline-flex items-center justify-end gap-1.5" :class="pressure !== 'normal' && 'text-warning'">
          <span v-if="pressure !== 'normal'" class="size-1.5 shrink-0 rounded-full bg-current" aria-hidden="true" />{{ pressures[pressure] }}
        </span>
        <span v-else class="text-dimmed">–</span>
        <span :class="top(machine.id, 'diskFree') && 'font-medium text-highlighted'">
          {{ bytes(machine.diskFree) }}<span v-if="top(machine.id, 'diskFree')" class="sr-only">, the most among online computers</span>
        </span>
      </button>
    </div>
  </template>
</template>

<style scoped>
.capacity {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 8% repeat(4, 14%);
  gap: 4px;
  align-items: center;
  width: 100%;
  padding: 12px 0;
  text-align: right;
}
@container (width < 620px) {
  .capacity { grid-template-columns: minmax(0, 1fr) repeat(4, 14%); }
  .cores { display: none; }
}
@container (width < 460px) {
  .capacity { grid-template-columns: minmax(0, 1fr) 13% 19% 17% 17%; column-gap: 7px; font-size: var(--text-xs); }
  .capacity svg { display: none; }
}
</style>
