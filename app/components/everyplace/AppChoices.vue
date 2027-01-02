<script setup lang="ts">
import type { CatalogApp } from "~/utils/connection-catalog"
import AppPill from "./AppPill.vue"
import AppPicker from "./AppPicker.vue"
import { useResizeObserver } from "@vueuse/core"

const props = defineProps<{ title: string; apps: CatalogApp[]; loading: boolean; failed: boolean }>()
const selected = defineModel<CatalogApp[]>({ required: true })
defineEmits<{ custom: []; retry: [] }>()
const picker = useTemplateRef("picker")
const strip = useTemplateRef("strip")
const visible = ref(0)
const list = computed(() => {
  const ids = new Set(selected.value.map(app => app.id))
  const shown = [...selected.value]
  const end = shown.length + 5
  for (const app of props.apps) {
    if (shown.length === end) break
    if (!ids.has(app.id)) shown.push(app)
  }
  return shown
})
function measure() {
  const row = strip.value
  if (!row) return
  visible.value = Array.from(row.children).filter(el => el.getBoundingClientRect().right <= row.getBoundingClientRect().right).length
}
useResizeObserver(strip, measure)
watch(list, measure, { flush: "post" })
function toggle(app: CatalogApp, remove: boolean) {
  selected.value = remove ? selected.value.filter(a => a.id !== app.id) : [app, ...selected.value]
}
</script>

<template>
  <div class="flex min-w-0 items-center gap-2">
    <div ref="strip" class="flex min-w-0 flex-1 gap-2 overflow-hidden py-1">
      <AppPill v-for="(app, i) in list" :key="app.id" class="shrink-0" :class="i >= visible && 'invisible'"
        :app="app" :remove="i < selected.length" @click="toggle(app, i < selected.length)" />
    </div>
    <UiButton variant="ghost" class="shrink-0" :label="(selected.length > visible ? '+' + (selected.length - visible) + ' · ' : '') + 'See more'" @click="picker?.open()" />
    <AppPicker ref="picker" :title="title" :apps="apps" :selected="selected" :loading="loading" :failed="failed"
      @choose="selected = $event" @custom="selected = $event; $emit('custom')" @retry="$emit('retry')" />
  </div>
</template>
