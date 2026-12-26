<script setup lang="ts">
import type { WorkspaceDetail } from "../../../shared/workspace"
import { skillSlug } from "../../../shared/skill-import"
import { newDraft } from "~/utils/guided-skill"
import { recommended, savedWorkflow, type Workflow } from "~/utils/workflows"
import PageHeader from "./PageHeader.vue"

const props = defineProps<{ workspace: WorkspaceDetail; compact?: boolean }>()
defineEmits<{ start: [workflow: Workflow]; all: [] }>()
const items = computed(() => props.workspace.items)
const singleMachine = computed(() => props.workspace.machines.length <= 1)
const groups = computed(() => {
  const saved: Workflow[] = []
  const skillNames = new Set<string>()
  for (const item of items.value) {
    const entry = savedWorkflow(item)
    if (entry) saved.push(entry)
    if (item.kind === "skill") skillNames.add(item.name)
  }
  const suggestions = recommended.filter(entry => !skillNames.has(skillSlug(entry.draft.title)))
  return [
    { title: "Your workflows", entries: saved },
    { title: "Recommended workflows", entries: suggestions },
  ].filter(group => group.entries.length)
})
const names = (apps: { name: string }[]) => apps.map(app => app.name).join(", ")
</script>

<template>
  <div class="grid min-w-0 content-start gap-8" :class="compact && singleMachine && (groups.length > 1 ? 'xl:grid-cols-2' : 'max-w-xl')">
    <UiButton v-if="compact && !groups.length" class="justify-self-start" variant="outline" label="Workflows" @click="$emit('all')" />
    <PageHeader v-if="!compact" title="Workflows">
      <UiButton icon="i-lucide-plus" label="New workflow" @click="$emit('start', { draft: newDraft(), icon: 'i-lucide-workflow' })" />
    </PageHeader>
    <section v-for="(group, i) in groups" :key="group.title" class="min-w-0">
      <div class="mb-2 flex min-h-8 items-center justify-between">
        <h2 class="text-sm font-medium text-muted">{{ group.title }}</h2>
        <UiButton v-if="compact && !i" variant="ghost" size="sm" label="View all" @click="$emit('all')" />
      </div>
      <button v-for="entry in group.entries.slice(0, compact ? 3 : undefined)" :key="entry.item?.id ?? entry.draft.title"
        type="button" class="everyplace-row gap-3 py-3" @click="$emit('start', entry)">
        <span class="grid size-10 shrink-0 place-items-center rounded-lg bg-elevated"><UiIcon :name="entry.icon" class="size-5" /></span>
        <span class="min-w-0 flex-1">
          <span class="block truncate font-medium">{{ entry.draft.title }}</span>
          <span class="flex items-center gap-1.5 text-xs text-muted">
            <span class="truncate">{{ names(entry.draft.inputs) || "Chat" }}</span>
            <UiIcon name="i-lucide-arrow-right" class="shrink-0" />
            <span class="truncate">{{ names(entry.draft.outputs) || "Chat" }}</span>
          </span>
        </span>
        <UiIcon name="i-lucide-chevron-right" class="text-muted" />
      </button>
    </section>
  </div>
</template>
