<script setup lang="ts">
import { searchCatalog, type CatalogApp } from "~/utils/connection-catalog"
import { groupApps } from "~/utils/app-groups"
import AppPill from "./AppPill.vue"

const props = defineProps<{ apps: CatalogApp[]; title: string; selected?: CatalogApp[]; loading?: boolean; failed?: boolean }>()
const emit = defineEmits<{ choose: [apps: CatalogApp[]]; custom: []; retry: [] }>()
const dialog = useTemplateRef("dialog")
const results = useTemplateRef("results")
const search = ref("")
const category = ref("All")
const groups = computed(() => groupApps(props.apps))
const categories = computed(() => [...groups.value.keys(), "Custom"])
const matches = computed(() => searchCatalog(groups.value.get(category.value) ?? [], search.value, "All categories"))
const draft = shallowRef<CatalogApp[]>([])
const limit = ref(60)
const more = ref(false)

function measure() {
  const el = results.value
  if (!el) return
  const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
  more.value = remaining > 2
  if (remaining < 100 && limit.value < matches.value.length) limit.value += 60
}
watch(matches, () => {
  limit.value = 60
  results.value?.scrollTo(0, 0)
  nextTick(measure)
}, { flush: "post" })
function open() {
  search.value = ""
  category.value = "All"
  draft.value = props.selected ?? []
  dialog.value?.showModal()
  nextTick(measure)
}
defineExpose({ open })
function choose(app: CatalogApp) {
  if (!props.selected) {
    dialog.value?.close()
    emit("choose", [app])
    return
  }
  draft.value = draft.value.some(a => a.id === app.id) ? draft.value.filter(a => a.id !== app.id) : [app, ...draft.value]
}
function custom() {
  dialog.value?.close()
  if (props.selected) emit("choose", draft.value)
  emit("custom")
}
</script>

<template>
  <dialog ref="dialog" :aria-label="title" class="m-auto h-[min(85dvh,46rem)] w-[min(94vw,64rem)] rounded-2xl bg-default text-default shadow-xl backdrop:bg-black/40 open:flex open:flex-col">
    <header class="flex items-center justify-between border-b border-default p-4">
      <h2 class="font-semibold">{{ title }}</h2>
      <UiButton variant="ghost" icon="i-lucide-x" aria-label="Close" @click="dialog?.close()" />
    </header>
    <div class="flex min-h-0 flex-1 max-sm:flex-col">
      <nav class="w-48 overflow-auto border-r border-default p-3 max-sm:hidden" aria-label="Categories">
        <button v-for="name in categories" :key="name" type="button" class="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-elevated"
          :class="category === name && 'bg-elevated font-medium text-action'" :aria-pressed="category === name" @click="category = name">{{ name }}</button>
      </nav>
      <select v-model="category" aria-label="Category" class="mx-4 mt-4 rounded-lg border border-default bg-default p-2 sm:hidden">
        <option v-for="name in categories" :key="name">{{ name }}</option>
      </select>
      <div v-if="category === 'Custom'" class="p-5">
        <UiButton icon="i-lucide-plus" label="Add custom connection" @click="custom" />
        <p class="mt-2 text-sm text-muted">Use your server’s public HTTPS address for MCP. Keep credentials in your agent.</p>
      </div>
      <div v-else class="flex min-h-0 min-w-0 flex-1 flex-col gap-4 p-4">
        <UiInput v-model="search" aria-label="Search apps" placeholder="Search apps or categories" autofocus />
        <p v-if="loading" role="status">Loading apps…</p>
        <UiButton v-if="failed" label="Retry loading apps" @click="emit('retry')" />
        <div ref="results" class="min-h-0 flex-1 overflow-y-auto" :class="more && 'mask-b-from-90%'" @scroll="measure">
          <div class="grid grid-cols-2 gap-2 p-1 md:grid-cols-3">
            <AppPill v-for="app in matches.slice(0, limit)" :key="app.id" :app="app" :selected="draft.some(a => a.id === app.id)" @click="choose(app)" />
          </div>
          <p v-if="!loading && !failed && !matches.length" class="text-sm text-muted">No matching apps.</p>
        </div>
      </div>
    </div>
    <footer v-if="selected" class="flex items-center gap-3 border-t border-default p-4">
      <div class="flex max-h-28 min-w-0 flex-1 flex-wrap gap-2 overflow-auto">
        <AppPill v-for="app in draft" :key="app.id" :app="app" remove @click="choose(app)" />
      </div>
      <UiButton label="Done" @click="dialog?.close(); emit('choose', draft)" />
    </footer>
  </dialog>
</template>
