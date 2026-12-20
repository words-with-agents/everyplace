<script setup lang="ts">
import type { Machine } from "../Workspace.vue"

/** What a webhook or task runs, and where. An empty `machineId` means any computer with quota, and `removed` one that is gone. */
const props = defineProps<{ workspaceId: string; machines: Machine[]; removed?: boolean }>()
const { groups } = useModelChoices(props.workspaceId, () => props.machines)
const provider = defineModel<string>("provider", { required: true })
const model = defineModel<string>("model", { required: true })
const project = defineModel<string>("project", { required: true })
const machineId = defineModel<string>("machineId", { required: true })
</script>

<template>
  <div class="grid gap-4 sm:grid-cols-2">
    <UiFormField label="Provider"><UiInput v-model="provider" required placeholder="claudeAgent" autocomplete="off" spellcheck="false" /></UiFormField>
    <UiFormField label="Model"><UiInput v-model="model" required placeholder="claude-opus-5-5" autocomplete="off" spellcheck="false" /></UiFormField>
  </div>
  <div class="flex flex-wrap gap-1">
    <template v-for="group in groups" :key="group.provider">
      <UiButton v-for="choice in group.models.filter(m => m.show)" :key="choice.key" variant="outline" size="sm"
        :icon="group.icon" :label="choice.name" :title="choice.id" :aria-pressed="provider === group.provider && model === choice.id"
        @click="provider = group.provider; model = choice.id" />
    </template>
  </div>
  <UiFormField label="Project">
    <UiInput v-model="project" required placeholder="Project name or folder" autocomplete="off" spellcheck="false" />
  </UiFormField>
  <UiFormField label="Computer">
    <select v-model="machineId" class="cursor-pointer bg-default pointer-coarse:min-h-11">
      <option v-if="removed" value="removed" disabled>Computer removed</option>
      <option value="">Any computer with quota</option>
      <option v-for="m in machines" :key="m.id" :value="m.id" :disabled="m.skillsOnly">{{ m.name }}{{ m.skillsOnly ? " (skills only)" : "" }}</option>
    </select>
  </UiFormField>
</template>
