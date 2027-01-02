<script setup lang="ts">
import { DESIGN_SHEET } from "../../../shared/design-sheet"
import { changedSinceDrawn, framedSheet } from "../../utils/design-sheet"
import { skillFiles } from "../../utils/skill-review"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import CopyPrompt from "./CopyPrompt.vue"
import LoadError from "./LoadError.vue"

const props = defineProps<{ skill: Item; workspace: WorkspaceDetail; loading?: boolean; error?: string | null }>()
const emit = defineEmits<{ close: []; retry: [] }>()
const sheet = computed(() => props.skill.files?.[DESIGN_SHEET])
const waiting = computed(() => Boolean(
  props.loading || ((props.skill.bodyDeferred || (props.skill.files === undefined && props.skill.filePaths?.includes(DESIGN_SHEET))) && !props.error),
))
const changed = computed(() => (sheet.value === undefined || props.skill.bodyDeferred)
  ? []
  : changedSinceDrawn(sheet.value, skillFiles({ ...props.skill, files: props.skill.files ?? {} })))
const prompt = computed(() => ({ workspace: props.workspace, item: { id: props.skill.id, kind: "skill" as const, version: props.skill.version } }))
</script>

<template>
  <div class="flex h-full flex-col">
    <div class="explorer-bar shrink-0">
      <button type="button" @click="emit('close')">{{ skill.name }}</button> / <h2 class="truncate font-semibold">Design sheet</h2>
      <div v-if="sheet !== undefined && !changed.length" class="ml-auto"><CopyPrompt action="fix-design" v-bind="prompt" /></div>
    </div>
    <p v-if="waiting" role="status" class="py-6 text-sm text-muted">Loading design sheet…</p>
    <LoadError v-else-if="error" :description="error ?? undefined" class="mt-4" title="Design sheet unavailable" label="Retry" @retry="emit('retry')" />
    <template v-else-if="sheet !== undefined">
      <div v-if="changed.length" class="flex flex-wrap items-center justify-between gap-2 py-2 text-sm" role="status">
        <p><span class="font-medium">This sheet is out of date.</span> <span class="text-muted">Changed since it was drawn: {{ changed.join(", ") }}.</span></p>
        <CopyPrompt action="draw-design" v-bind="prompt" />
      </div>
      <iframe
        :key="skill.version" :srcdoc="framedSheet(sheet)" :title="`Design sheet for ${skill.name}`"
        sandbox="allow-scripts" referrerpolicy="no-referrer"
        class="min-h-[75dvh] w-full flex-1 border-0 lg:min-h-0"
      />
    </template>
    <UiEmpty v-else icon="i-mingcute-palette-line" title="See this design on one page" description="Your agent draws every value, logo and rule, and lists what is missing.">
      <template #actions><CopyPrompt action="draw-design" v-bind="prompt" /></template>
    </UiEmpty>
  </div>
</template>
