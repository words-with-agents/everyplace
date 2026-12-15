<script setup lang="ts">
import type { ComputerSession } from "../../../shared/computer-activity"
import type { Machine } from "../Workspace.vue"
import { bytes, online } from "../../utils/computer"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ machines: Machine[]; sessions: ComputerSession[] }>()
defineEmits<{ machine: [id: string] }>()
const now = useClock(15_000)
const metrics = { memoryFree: "Free RAM", diskFree: "Free disk" }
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
})).sort((a, b) => (b.machine[sort.value] ?? -1) - (a.machine[sort.value] ?? -1)))
const best = computed(() => rows.value.find(r => r.online && r.machine[sort.value])?.machine)
</script>

<template>
  <h1 class="text-2xl font-semibold tracking-tight text-highlighted">Capacity</h1>
  <p class="mt-2 mb-4 text-sm text-muted">Last reported by each computer. Choose a column to sort.</p>
  <div class="capacity border-b border-default text-xs text-muted">
    <span class="text-left">Computer</span>
    <span>Running</span>
    <button v-for="(label, key) in metrics" :key="key" type="button" class="text-right" :aria-pressed="sort === key" @click="sort = key">
      <span v-if="sort === key" aria-hidden="true">↓ </span>{{ label }}
    </button>
  </div>
  <button
    v-for="{ machine, online, running } in rows" :key="machine.id" type="button"
    class="capacity border-b border-default text-sm tabular-nums hover:bg-muted" @click="$emit('machine', machine.id)"
  >
    <span class="flex min-w-0 items-center gap-2 text-left">
      <ComputerDevice :icon="machine.icon" class="w-9 shrink-0" />
      <span class="min-w-0 truncate font-medium">{{ machine.name }}<small v-if="!online" class="block text-xs text-muted">Offline</small></span>
    </span>
    <span>{{ running ?? "–" }}</span>
    <span>{{ bytes(machine.memoryFree) }}</span>
    <span>{{ bytes(machine.diskFree) }}</span>
  </button>
  <p v-if="best" class="mt-7 border-l-2 border-default pl-3 text-sm wrap-anywhere text-muted">
    {{ best.name }} has the most free {{ sort === 'memoryFree' ? 'memory' : 'disk space' }} among online computers.
  </p>
</template>

<style scoped>
.capacity {
  display: grid;
  grid-template-columns: minmax(0, 1fr) repeat(3, 17%);
  gap: 4px;
  align-items: center;
  width: 100%;
  padding: 12px 0;
  text-align: right;
}
@container (width < 460px) {
  .capacity { grid-template-columns: minmax(0, 1fr) 15% 21% 21%; font-size: var(--text-xs); }
  .capacity svg { display: none; }
}
</style>
