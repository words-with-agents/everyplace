<script setup lang="ts">
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import type { CatalogApp } from "~/utils/connection-catalog"
import { pickerApps, type ConnectionInventoryApp, type ConnectionRow } from "~/utils/connection-migration"
import AppPicker from "./AppPicker.vue"
import ConnectionEditor, { type ConnectionRequest } from "./ConnectionEditor.vue"

const props = defineProps<{
  workspace: WorkspaceDetail
  inventory: ConnectionInventoryApp[]
  rows: ConnectionRow<Item>[]
  catalog?: CatalogApp[]
  catalogStatus: string
  term?: string
}>()
const emit = defineEmits<{ refresh: []; loadCatalog: [] }>()
const EMPTY_APPS: CatalogApp[] = []
const picker = useTemplateRef("picker")
const pickerOpen = ref(false)
const apps = computed(() => pickerOpen.value ? pickerApps(props.catalog ?? [], props.rows, props.inventory) : EMPTY_APPS)
const request = shallowRef<ConnectionRequest>()
let queue: ConnectionRequest[] = []

function open(id?: string) {
  pickerOpen.value = true
  if (props.catalogStatus === "idle") emit("loadCatalog")
  picker.value?.open(id ? apps.value.filter(app => app.id === id) : [])
}
defineExpose({ open })
function start(selected: CatalogApp[], custom = false) {
  const current = apps.value
  queue = selected.map(selectedApp => ({ app: current.find(app => app.id === selectedApp.id) ?? selectedApp }))
  if (custom) queue.unshift({})
  request.value = queue.shift()
  pickerOpen.value = false
}
</script>

<template>
  <AppPicker ref="picker" title="Add connections" :apps="apps" :selected="[]" :loading="catalogStatus === 'pending'" :failed="catalogStatus === 'error'"
    @close="pickerOpen = false" @retry="emit('loadCatalog')" @choose="start" @custom="start($event, true)" />
  <ConnectionEditor :term="term" :request="request" :workspace="workspace" :inventory="inventory"
    @refresh="emit('refresh')" @saved="request = queue.shift()" />
</template>
