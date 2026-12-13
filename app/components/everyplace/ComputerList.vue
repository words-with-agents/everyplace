<script setup lang="ts">
import type { ComputerSession } from "../../../shared/computer-activity"
import type { WorkspaceDetail } from "../Workspace.vue"
import { online } from "../../utils/computer"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{
  workspace: WorkspaceDetail
  selected: string | null
  sessions: ComputerSession[]
  needsInput: boolean
  searchable?: boolean
}>()
const emit = defineEmits<{ select: [id: string | null]; inbox: []; add: [] }>()
const now = useClock(15_000)
const query = ref("")
const machines = computed(() => props.workspace.machines.filter(m => m.name.toLowerCase().includes(query.value.trim().toLowerCase())))
const waiting = computed(() => props.sessions.filter(s => s.status === "waiting").length)
const running = computed(() => {
  const counts = new Map<string, number>()
  for (const { status, machineId } of props.sessions) {
    if (status === "running") counts.set(machineId, (counts.get(machineId) ?? 0) + 1)
  }
  return counts
})
function first(event: KeyboardEvent) {
  if (!event.isComposing && machines.value[0]) emit("select", machines.value[0].id)
}
</script>

<template>
  <nav aria-label="Computers" class="computer-list flex min-w-0 flex-col gap-0.5">
    <UiInput
      v-if="searchable" v-model="query" autofocus type="search" aria-label="Computer name" placeholder="Search computers"
      icon="i-lucide-search" class="mb-3" @keydown.enter.prevent="first"
    />
    <template v-if="!query">
      <button type="button" class="everyplace-nav" :aria-current="!selected && !needsInput ? 'page' : undefined" @click="emit('select', null)">
        <UiIcon name="i-lucide-layers" /> All computers
        <span class="ml-auto text-xs text-muted">{{ workspace.machines.length }}</span>
      </button>
      <button v-if="waiting || needsInput" type="button" class="everyplace-nav" :aria-current="needsInput ? 'page' : undefined" @click="emit('inbox')">
        <UiIcon name="i-lucide-inbox" /> Needs input
        <span class="ml-auto rounded bg-amber-500/20 px-1.5 text-xs text-highlighted">{{ waiting }}</span>
      </button>
      <h2 class="mt-5 mb-1 px-2.5 text-[11.5px] font-medium text-muted">Computers</h2>
    </template>
    <button
      v-for="m in machines" :key="m.id" type="button" class="everyplace-nav group min-h-[52px]" :title="m.name"
      :aria-current="selected === m.id ? 'page' : undefined" @click="emit('select', m.id)"
    >
      <span class="relative shrink-0" aria-hidden="true">
        <ComputerDevice :icon="m.icon" class="w-[39px] transition-transform group-hover:scale-110 max-[1021px]:w-[33px] max-[831px]:w-[30px]" />
        <span
          class="absolute -right-0.5 -bottom-px size-[9px] rounded-full border border-default"
          :class="!online(m, now) ? 'bg-neutral-400' : m.revision < 0 ? 'bg-amber-500' : 'bg-emerald-500'"
        />
      </span>
      <span>{{ m.name }}</span>
      <span v-if="running.has(m.id)" class="ml-auto shrink-0 text-xs text-muted" :aria-label="`${running.get(m.id)} running`">{{ running.get(m.id) }}</span>
    </button>
    <p v-if="query && !machines.length" class="p-3 text-sm text-muted">No matching computers.</p>
    <button type="button" class="everyplace-nav mt-2" @click="emit('add')">
      <UiIcon name="i-lucide-plus" class="mx-2.5 max-[831px]:mx-1.5" /> Add computer
    </button>
  </nav>
</template>

<style scoped>
.computer-list .everyplace-nav {
  font-size: 13px;
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}
.computer-list .everyplace-nav[aria-current] {
  font-weight: 560;
}
@media (min-width: 661px) and (max-width: 830px) {
  .computer-list .everyplace-nav { padding-inline: 7px; gap: 7px; font-size: 12px; }
}
</style>
