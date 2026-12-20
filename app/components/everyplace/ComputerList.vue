<script setup lang="ts">
import type { ComputerSession } from "../../../shared/computer-activity"
import type { WorkspaceDetail } from "../../../shared/workspace"
import { online } from "../../utils/computer"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{
  workspace: WorkspaceDetail
  selected: string | null
  sessions: ComputerSession[]
  needsInput: boolean
}>()
const emit = defineEmits<{ select: [id: string | null]; inbox: []; add: [] }>()
const now = useClock(15_000)
const waiting = computed(() => props.sessions.filter(s => s.status === "waiting").length)
const running = computed(() => {
  const counts = new Map<string, number>()
  for (const { status, machineId } of props.sessions) {
    if (status === "running") counts.set(machineId, (counts.get(machineId) ?? 0) + 1)
  }
  return counts
})
</script>

<template>
  <nav aria-label="Computers" class="computer-list flex min-w-0 flex-col gap-0.5">
    <button type="button" class="everyplace-nav" :aria-current="!selected && !needsInput ? 'page' : undefined" @click="emit('select', null)">
      <UiIcon name="i-lucide-layers" /> All computers
      <span class="ml-auto text-xs text-muted">{{ workspace.machines.length }}</span>
    </button>
    <button v-if="waiting || needsInput" type="button" class="everyplace-nav" :aria-current="needsInput ? 'page' : undefined" @click="emit('inbox')">
      <UiIcon name="i-lucide-inbox" /> Needs input
      <span class="ml-auto rounded bg-muted px-1.5 text-xs text-highlighted">{{ waiting }}</span>
    </button>
    <h2 class="mt-5 mb-1 px-2.5 text-xs font-medium text-muted">Computers</h2>
    <button
      v-for="m in workspace.machines" :key="m.id" type="button" class="everyplace-nav group min-h-[52px]" :title="m.name"
      :aria-current="selected === m.id ? 'page' : undefined" @click="emit('select', m.id)"
    >
      <span class="relative shrink-0" aria-hidden="true">
        <ComputerDevice :icon="m.icon" class="w-[39px] transition-transform group-hover:scale-110 max-[1021px]:w-[33px] max-[831px]:w-[30px]" />
        <span
          class="absolute -right-0.5 -bottom-px size-[9px] rounded-full border border-default"
          :class="!online(m, now) ? 'bg-quiet' : m.revision < 0 ? 'bg-action' : 'bg-inverted'"
        />
      </span>
      <span class="min-w-0 flex-1 text-left">
        <span class="block truncate">{{ m.name }}</span>
        <span v-if="!m.skillsOnly && (m.accountSelection?.claude || m.accountSelection?.codex)" class="mt-0.5 flex flex-wrap gap-1">
          <UiBadge v-if="m.accountSelection?.claude" class="max-w-full" :title="`Claude · ${m.accountSelection.claude}`">
            <span class="truncate">Claude · {{ m.accountSelection.claude }}</span>
          </UiBadge>
          <UiBadge v-if="m.accountSelection?.codex" class="max-w-full" :title="`Codex · ${m.accountSelection.codex}`">
            <span class="truncate">Codex · {{ m.accountSelection.codex }}</span>
          </UiBadge>
        </span>
      </span>
      <span v-if="running.has(m.id)" class="ml-auto shrink-0 text-xs text-muted" :aria-label="`${running.get(m.id)} running`">{{ running.get(m.id) }}</span>
    </button>
    <button type="button" class="everyplace-nav mt-2" @click="emit('add')">
      <UiIcon name="i-lucide-plus" class="mx-2.5 max-[831px]:mx-1.5" /> Add computer
    </button>
  </nav>
</template>

<style scoped>
.computer-list .everyplace-nav {
  font-size: var(--text-sm);
  color: var(--ui-text);
  font-variant-numeric: tabular-nums;
}
.computer-list .everyplace-nav[aria-current] {
  font-weight: 560;
}
@media (min-width: 661px) and (max-width: 830px) {
  .computer-list .everyplace-nav { padding-inline: 8px; gap: 8px; font-size: var(--text-xs); }
}
</style>
