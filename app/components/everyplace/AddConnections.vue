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

function open(id?: string) {
  pickerOpen.value = true
  if (props.catalogStatus === "idle") emit("loadCatalog")
  const app = id ? apps.value.find(app => app.id === id) : undefined
  if (app) start(app)
  else picker.value?.open()
}
defineExpose({ open })
function start(app?: CatalogApp) {
  request.value = { app }
  pickerOpen.value = false
}
</script>

<template>
  <AppPicker ref="picker" title="Add connections" :apps="apps" :loading="catalogStatus === 'pending'" :failed="catalogStatus === 'error'"
    @close="pickerOpen = false" @retry="emit('loadCatalog')" @choose="start($event[0])" @custom="start()" />
  <ConnectionEditor :term="term" :request="request" :workspace="workspace" :inventory="inventory"
    @refresh="emit('refresh')" @saved="request = undefined" />
</template>
