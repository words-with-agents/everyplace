<script setup lang="ts">
import { diagnoseMachines } from "../../../shared/doctor"
import type { WorkspaceDetail } from "../../../shared/workspace"
import type { ComputerSession } from "../../../shared/computer-activity"
import type { ComputerLink } from "../../utils/link-sessions"
import { online } from "../../utils/computer"
import ComputerGauge from "./ComputerGauge.vue"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ workspace: WorkspaceDetail; sessions: ComputerSession[]; links: Map<string, ComputerLink> }>()
defineEmits<{ select: [id: string] }>()
const { everyplaceBuilt } = useRuntimeConfig().public
const now = useClock(15_000)
const computerColor = useComputerColor()
const machineHealth = computed(() => props.workspace.machines.map(machine => {
  const isOnline = online(machine, now.value)
  const findings = diagnoseMachines({ ...props.workspace, machines: [machine] }, now.value.getTime(), everyplaceBuilt)
  return { machine, finding: findings[0], online: isOnline, peak: isOnline ? machine.load : null }
}))
const runningByMachine = computed(() => {
  const counts = new Map<string, number>()
  for (const s of props.sessions) {
    if (s.status === "running") counts.set(s.machineId, (counts.get(s.machineId) ?? 0) + 1)
  }
  return counts
})
const rows = computed(() => machineHealth.value.map(entry => ({
  ...entry,
  running: props.links.get(entry.machine.id) === "live" ? (runningByMachine.value.get(entry.machine.id) ?? 0) : null,
})))
</script>

<template>
  <section class="@container">
    <h1 class="computer-heading mb-6">Computers</h1>
    <div class="space-y-3">
      <button v-for="{ machine, finding, online, running, peak } in rows" :key="machine.id" type="button"
        class="grid w-full grid-cols-4 items-center gap-3 rounded-xl border border-default p-4 text-center text-xs tabular-nums hover:bg-muted @2xl:grid-cols-[minmax(0,1fr)_14%_9%_14%_14%_15%]"
        @click="$emit('select', machine.id)">
        <span class="col-span-3 flex min-w-0 items-center gap-3 text-left @2xl:col-span-1">
          <ComputerDevice :icon="machine.icon" class="w-16 shrink-0 @3xl:w-24" />
          <span class="min-w-0">
            <span class="block truncate text-base font-semibold"><i class="mr-1 inline-block size-1.5 rounded-full align-middle" :style="{ background: computerColor(machine.id) }" />{{ machine.name }}</span>
            <span class="text-muted">{{ online ? workspace.primaryMachineId === machine.id ? 'Primary' : 'Online' : 'Offline' }}</span>
          </span>
        </span>
        <ComputerGauge name="CPU" :cpu="machine.load?.cpu ?? null" :cores="machine.setup?.cores" :peak="peak?.cpuPeak" />
        <span class="flex flex-col gap-1">
          <span class="text-muted">Running</span>
          <strong class="flex h-16 items-center justify-center gap-1.5 text-xl font-semibold" :class="!running && 'text-muted'">
            <i v-if="running" class="size-2 rounded-full bg-success" />{{ running ?? '–' }}
          </strong>
        </span>
        <ComputerGauge name="Memory" :free="machine.memoryFree" :total="machine.setup?.memoryTotal" :peak="peak?.memoryFreeLow" />
        <ComputerGauge name="Disk" :free="machine.diskFree" :total="machine.doctor?.result?.disk?.total" />
        <span class="row-start-1 col-start-4 text-right @2xl:row-auto @2xl:col-auto" :class="finding ? 'text-action' : 'text-muted'" :title="finding?.detail">
          {{ finding ? 'Needs you' : machine.doctor?.result ? 'Healthy' : 'Not checked' }}
        </span>
      </button>
    </div>
  </section>
</template>
