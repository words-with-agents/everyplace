<script setup lang="ts">
import type { WorkspaceDetail } from "../../../shared/workspace"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const id = useComputerScope()
const selected = computed(() => props.workspace.machines.find(m => m.id === id.value))
</script>

<template>
  <label class="relative inline-flex min-h-10 min-w-0 max-w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-sm font-medium hover:bg-elevated focus-within:ring-2">
    <ComputerDevice v-if="selected" class="w-9 shrink-0" :icon="selected.icon" />
    <UiIcon v-else name="i-lucide-layers" class="shrink-0" />
    <span class="truncate">{{ selected?.name ?? "All computers" }}</span>
    <UiIcon name="i-lucide-chevron-down" class="shrink-0 text-muted" />
    <select v-model="id" aria-label="Computer scope" class="absolute inset-0 size-full cursor-pointer opacity-0">
      <option value="">All computers</option>
      <option v-for="m in workspace.machines" :key="m.id" :value="m.id">{{ m.name }}</option>
    </select>
  </label>
</template>
