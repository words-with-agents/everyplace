<script setup lang="ts">
import type { Item, WorkspaceDetail } from "../Workspace.vue"
import AgentMatrix from "./AgentMatrix.vue"
import MachineStatus from "./MachineStatus.vue"
import SkillProjects from "./SkillProjects.vue"

const props = defineProps<{ item: Item; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const machines = useScopedMachines(() => props.workspace)
</script>

<template>
  <SkillProjects :item="item" :workspace="workspace" @refresh="emit('refresh')" />
  <AgentMatrix :rows="[{ items: [item] }]" :workspace="workspace" :row-key="() => item.id" :row-name="() => item.name"
    noun="skill" row-label="Skill" @refresh="emit('refresh')">
    <template #row-head><span class="wrap-anywhere">{{ item.name }}</span></template>
  </AgentMatrix>
  <p v-if="!machines.length" class="text-sm text-muted">Pair a computer to sync this skill.</p>
  <ul v-else>
    <li v-for="machine in machines" :key="machine.id" class="flex flex-wrap items-center justify-between gap-2 border-t border-default py-3 text-sm">
      <span class="wrap-anywhere">{{ machine.name }}</span>
      <MachineStatus :machine="machine" :revision="workspace.revision" />
    </li>
  </ul>
</template>
