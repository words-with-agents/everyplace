<script setup lang="ts">
import type { ConnectionRequest } from "./ConnectionEditor.vue"
import LoadError from "./LoadError.vue"
import { isLandingfolioMcp } from "~~/shared/connection-url"
import { claudeConnector } from "~~/shared/chat"
import { connectionConfig, logoStyle, searchCatalog, type CatalogApp } from "~/utils/connection-catalog"
import { availableConnectionApps, canRecordDirectRead, connectionRows, connectionSearchIndex, filterConnections, inventoryDisplay, connectionHost as host, indexCatalog, linkedConnection, recordDirectRead, type ConnectionInventoryApp, type ConnectionRow } from "~/utils/connection-migration"
import AgentMatrix from "./AgentMatrix.vue"
import PluginTargets from "./PluginTargets.vue"
import ConnectionAccountStatus from "./ConnectionAccountStatus.vue"
import ReadPreference from "./ReadPreference.vue"
import CopyPrompt from "./CopyPrompt.vue"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import type { PaletteTarget } from "./CommandPalette.vue"

const AddConnections = defineAsyncComponent(() => import("./AddConnections.vue"))
const ConnectionDiagnostics = defineAsyncComponent(() => import("./ConnectionDiagnostics.vue"))
const ConnectionEditor = defineAsyncComponent(() => import("./ConnectionEditor.vue"))
const ExecutorImport = defineAsyncComponent(() => import("./ExecutorImport.vue"))
const moreSetupOpen = ref(false)
const diagnosticsOpen = ref(false)

const props = defineProps<{
  workspace: WorkspaceDetail
  itemId?: string
  linkedAppId?: string | null
  catalog?: CatalogApp[]
  catalogStatus: "idle" | "pending" | "success" | "error"
  /** An app to add, or a term to find in all apps, chosen in the search. */
  request?: Exclude<PaletteTarget, { view: unknown }>
}>()
const emit = defineEmits<{ refresh: []; loadCatalog: []; handled: [] }>()
const toast = useToast()

const items = computed(() => props.workspace.items)
const connections = computed(() => items.value.filter((item) => item.kind === "connection"))
const inventory = computed(() => inventoryDisplay(props.workspace.inventory, connections.value))
const catalogIndex = computed(() => props.catalog ? indexCatalog(props.catalog) : undefined)
// Made here, not in Workspace, so the server sends the list instead of "No connections yet".
const rows = computed(() => connectionRows(connections.value, inventory.value, catalogIndex.value ?? []))
const query = ref("")
const term = computed(() => query.value.trim())
const hasInventory = computed(() => !!inventory.value.length)
const current = computed(() => props.workspace.machines.filter((m) => m.revision >= props.workspace.revision).length)

const searchIndex = computed(() => connectionSearchIndex(rows.value))
const filtered = computed(() => term.value ? filterConnections(rows.value, searchIndex.value, term.value) : rows.value)
const rowId = (row: ConnectionRow<Item>) => row.app?.slug ?? row.items[0]!.id
const rowName = (row: ConnectionRow<Item>) => row.app?.name ?? row.items[0]!.name
const selectedId = ref(props.itemId)
const selected = computed(() => filtered.value.find(row => rowId(row) === selectedId.value || row.items.some(item => item.id === selectedId.value)))
const pendingSetup = (row: ConnectionRow<Item>) => row.app?.status === "pending" || !row.items.length
const groups = computed(() => [
  { title: "Saved", rows: filtered.value.filter(row => !pendingSetup(row)) },
  { title: "Pending setup", rows: filtered.value.filter(pendingSetup) },
])
const warning = (row: ConnectionRow<Item>) => row.app?.status === "attention" ? "Action needed" : pendingSetup(row) ? "Pending setup" : undefined
const panel = useTemplateRef("panel")
async function select(row?: ConnectionRow<Item>) {
  selectedId.value = row && rowId(row)
  await nextTick()
  panel.value?.focus({ preventScroll: true })
  panel.value?.scrollIntoView({ block: "start" })
}

const category = ref("All categories")
watch(term, value => {
  selectedId.value = undefined
  if (!value) category.value = "All categories"
  else if (props.catalogStatus === "idle") emit("loadCatalog")
})
const categories = computed(() => {
  const values = new Set(props.catalog?.map(app => app.category))
  return ["All categories", "Direct MCP", ...Array.from(values).sort()]
})
const available = computed(() => availableConnectionApps(props.catalog ?? [], connections.value, inventory.value))
const matches = computed(() => term.value ? searchCatalog(available.value, term.value, category.value) : [])
const pageSize = 48
const page = ref(1)
const pages = computed(() => Math.ceil(matches.value.length / pageSize))
watch([term, category], () => { page.value = 1 })
watch(pages, count => { page.value = Math.max(1, Math.min(page.value, count)) })
const suggestions = computed(() => matches.value.slice((page.value - 1) * pageSize, page.value * pageSize))
const browse = useTemplateRef("browse")
function changePage(next: number) {
  page.value = next
  browse.value?.focus({ preventScroll: true })
  browse.value?.scrollIntoView({ block: "start" })
}

const rowLogos = computed(() => {
  const index = catalogIndex.value
  const logos = new Map<ConnectionRow<Item>, ReturnType<typeof logoStyle>>()
  for (const row of rows.value) {
    const item = row.items[0]
    const icon = row.icon ?? (item
      ? (index?.byHost.get(host(item.body)) ?? index?.byName.get(item.name))?.icon
      : undefined)
    if (icon !== undefined) logos.set(row, logoStyle(icon))
  }
  return logos
})
const connectedLogo = (row: ConnectionRow<Item>) => rowLogos.value.get(row)

const editor = useTemplateRef("editor")
const request = shallowRef<ConnectionRequest>()
const editorMounted = ref(false)
function edit(options: ConnectionRequest = {}) {
  editorMounted.value = true
  request.value = options
}
const verifying = ref(false)
const verification = shallowRef<{ name: string; address: string; profile: string; workspaceId: string; report: NonNullable<ReturnType<typeof recordDirectRead>> }>()
function reviewRead(app: ConnectionInventoryApp | undefined, item: Item) {
  if (!app) return
  const { inventory, items, importProfile, id } = props.workspace
  const report = recordDirectRead(inventory, app.slug, item, items)
  if (!report) return
  verification.value = { name: item.name, address: host(item.body), profile: importProfile, workspaceId: id, report }
  verifying.value = true
}

const savingRead = ref(false)
async function confirmRead() {
  const read = verification.value
  if (!read) return
  savingRead.value = true
  try {
    await $fetch(`/api/workspaces/${read.workspaceId}/inventory`, { method: "POST", body: { ...read.report, profile: read.profile } })
    toast.add({ title: "Direct read verified" })
  } catch (error) {
    toast.add({ title: "Couldn’t record the direct read", description: problemText(error), color: "error" })
  } finally {
    verifying.value = false
    savingRead.value = false
    emit("refresh")
  }
}
function configCopied(items: Item[]) {
  toast.add({ title: "Configuration copied", description: items.some(item => isLandingfolioMcp(item.body))
    ? "Replace YOUR_LANDINGFOLIO_TOKEN with your dashboard token in your MCP client's settings."
    : "Paste it into your MCP client's settings." })
}

const picker = useTemplateRef("picker")
const pickerMounted = ref(false)
function browseApps() {
  pickerMounted.value = true
  picker.value?.open()
}
// The first request loads the picker, which opens once it is in the page.
watch(picker, loaded => loaded?.open())
defineExpose({ browseApps })
onMounted(() => {
  const item = connections.value.find(item => item.id === props.itemId)
  if (item) edit({ item })
})
const linkedApp = computed(() => linkedConnection(props.linkedAppId, rows.value, catalogIndex.value ?? props.catalog))
const linkedAppReady = computed(() => !!linkedApp.value && (props.catalogStatus === "success" || !!linkedApp.value.app))
watch([() => props.linkedAppId, linkedAppReady], ([id, ready]) => {
  if (id === undefined) return
  if (props.itemId !== undefined) return
  request.value = undefined
  selectedId.value = undefined
  if (!ready) return
  const target = linkedApp.value
  if (target?.row) selectedId.value = rowId(target.row)
  if (target?.app) edit({ app: target.app })
}, { immediate: true })
watch(() => props.request, request => {
  if (!request) return
  if ("app" in request) edit({ app: request.app })
  else query.value = request.apps
  emit("handled")
}, { immediate: true })
function addToClaude(item: Item) {
  const address = item.body.trim()
  if (window.confirm(`Share this connection address with Claude to set up a connector?\n\n${address}`))
    window.open(claudeConnector(item.name, address), "_blank", "noopener,noreferrer")
}
const actions = (item: Item) => [
  [
    { label: "Add to Claude", icon: "i-simple-icons-claude", onSelect: () => addToClaude(item) },
    { label: "Edit", icon: "i-lucide-pencil", onSelect: () => edit({ item }) },
  ],
  [{ label: "Remove", icon: "i-lucide-trash-2", color: "error" as const, onSelect: () => edit({ item, removing: true }) }],
]
</script>

<template>
  <div class="explorer">
    <aside class="explorer-list" :class="selected && 'max-lg:hidden'" aria-label="Connection list">
      <div class="explorer-bar">
        <NuxtLink :to="'/plugins?workspace=' + encodeURIComponent(workspace.id)" class="truncate text-muted hover:underline">Library</NuxtLink>
        <span aria-hidden="true" class="text-dimmed max-lg:hidden">/</span>
        <h1 tabindex="-1" class="font-semibold">Connections</h1>
        <UiTooltip v-slot="{ trigger }" v-if="rows.length || term" text="Add connection">
          <UiButton v-bind="trigger" class="ml-auto shrink-0" icon="i-lucide-plus" size="sm" variant="outline" aria-label="Add connection" @click="browseApps" />
        </UiTooltip>
      </div>
      <div v-if="term" class="my-2 flex items-center gap-1 text-sm text-muted lg:mx-2">
        <span class="min-w-0 truncate">Matching “{{ term }}”</span>
        <UiButton size="xs" variant="ghost" icon="i-lucide-x" aria-label="Clear search" @click="query = ''" />
      </div>
      <nav v-if="rows.length" class="explorer-tree" aria-label="Connections">
        <button type="button" class="everyplace-nav" :aria-current="!selected ? 'page' : undefined" @click="select()">
          <UiIcon name="i-lucide-list" />All connections<span class="everyplace-count">{{ filtered.length }}</span>
        </button>
        <template v-for="group in groups" :key="group.title">
          <details v-if="group.rows.length" open>
            <summary><UiIcon name="i-lucide-chevron-right" />{{ group.title }}<span class="everyplace-count">{{ group.rows.length }}</span></summary>
            <div class="explorer-branch">
              <button
                v-for="row in group.rows" :key="rowId(row)" type="button" class="everyplace-nav"
                :aria-current="row === selected ? 'page' : undefined" @click="select(row)"
              >
                <span v-if="connectedLogo(row)" class="app-logo" :style="connectedLogo(row)" aria-hidden="true" />
                <UiIcon v-else name="i-mingcute-plugin-2-line" />
                <span class="truncate">{{ rowName(row) }}</span>
                <UiIcon v-if="warning(row)" name="i-lucide-triangle-alert" class="ml-auto shrink-0 text-warning" />
                <span v-if="warning(row)" class="sr-only">{{ warning(row) }}</span>
              </button>
            </div>
          </details>
        </template>
      </nav>
    </aside>

    <div ref="panel" tabindex="-1" class="explorer-panel flex min-w-0 scroll-mt-20 flex-col gap-6 outline-none" :class="!selected && 'lg:pt-6'">
      <p v-if="itemId === undefined && linkedAppReady && linkedApp?.saved" role="status" class="text-sm text-muted">The linked app already has a saved connection.</p>
      <p v-else-if="itemId === undefined && (linkedAppId === null || (linkedAppId && !linkedAppReady && catalogStatus === 'success'))" role="status" class="text-sm text-muted">The linked app is unavailable.</p>
      <LoadError
        v-else-if="itemId === undefined && linkedAppId && !linkedAppReady && !term && catalogStatus === 'error'"
        title="App catalog unavailable" label="Retry apps" @retry="emit('loadCatalog')"
      />
      <UiButton v-if="selected" class="self-start lg:hidden" variant="ghost" icon="i-lucide-arrow-left" label="All connections" @click="select()" />
      <div v-if="!rows.length && !term" class="flex flex-col items-start gap-4 pt-4">
        <UiIcon name="i-mingcute-plugin-2-line" class="text-2xl text-action" />
        <h2 class="text-lg font-semibold">No connections yet</h2>
        <div class="flex flex-wrap gap-2">
          <UiButton icon="i-lucide-search" label="Search apps" aria-haspopup="dialog" @click="browseApps" />
          <UiButton variant="ghost" label="Add custom connection" @click="edit()" />
        </div>
      </div>

      <section v-else-if="filtered.length" class="flex flex-col gap-3">
        <header v-if="selected" class="explorer-bar flex-wrap justify-between">
          <h2 class="flex min-w-0 items-center gap-2 font-semibold wrap-anywhere">
            <span v-if="connectedLogo(selected)" class="app-logo" :style="connectedLogo(selected)" aria-hidden="true" />
            {{ rowName(selected) }}
          </h2>
        </header>
        <AgentMatrix
          v-if="!selected" :rows="filtered" :workspace="workspace" :row-key="rowId" :row-name="rowName" noun="connection" row-label="Connection"
          @refresh="emit('refresh')"
        >
          <template #row-head="{ row }">
            <button type="button" class="everyplace-row flex-wrap gap-x-3 gap-y-1 py-3 max-md:mx-0 max-md:w-full max-md:gap-x-1.5 max-md:px-0" @click="select(row)">
              <span v-if="connectedLogo(row)" class="app-logo" :style="connectedLogo(row)" aria-hidden="true" />
              <UiIcon v-else name="i-mingcute-plugin-2-line" />
              <span class="min-w-0 flex-1">
                <span class="block text-sm font-medium wrap-anywhere md:truncate">{{ rowName(row) }}</span>
                <span class="block truncate text-xs text-muted">{{ row.items.length ? row.items.map(item => host(item.body)).join(', ') : 'No address saved' }}</span>
              </span>
              <span v-if="row.app" class="min-w-0 basis-full">
                <ConnectionAccountStatus :app="row.app" :saved="!!row.items.length" compact />
              </span>
            </button>
          </template>
        </AgentMatrix>
        <div v-else class="divide-y divide-default border-y border-default">
          <PluginTargets v-if="selected.items.length" :items="selected.items" :workspace="workspace" @refresh="emit('refresh')" />
          <div v-if="selected.app" class="flex items-center justify-between gap-2 py-4">
            <div>
              <ConnectionAccountStatus :app="selected.app" :saved="!!selected.items.length" />
              <p class="mt-2 text-xs text-muted">Account states reflect the last import. A direct read covers one test.</p>
            </div>
            <UiButton v-if="selected.setup" variant="outline" label="Set up" :aria-label="`Set up ${selected.setup.name} ${selected.setup.url ? 'directly' : 'via Executor'}`" @click="edit({ app: selected.setup })" />
          </div>
          <div v-for="item in selected.items" :key="item.id" class="flex flex-wrap items-center gap-2 py-4">
            <div class="mr-auto min-w-0">
              <p class="text-sm font-medium wrap-anywhere">{{ item.name }}</p>
              <p class="font-mono text-xs text-muted wrap-anywhere">{{ host(item.body) }}</p>
            </div>
            <UiCopyButton size="sm" variant="outline" label="Copy MCP configuration" :value="connectionConfig([item])" @copy="configCopied([item])" />
            <UiButton v-if="canRecordDirectRead(selected.app, item)" size="sm" variant="outline" label="Record verified read" @click="reviewRead(selected.app, item)" />
            <UiDeferredMenu v-slot="{ trigger }" :items="actions(item)" :content="{ align: 'end' }">
              <UiButton v-bind="trigger" variant="ghost" icon="i-lucide-ellipsis" :loading="editor?.busy === item.id" :aria-label="`Options for ${item.name}`" />
            </UiDeferredMenu>
          </div>
        </div>
        <div v-if="!selected && !term && connections.length" class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-sm text-dimmed">
            <template v-if="hasInventory">{{ connections.length }} saved {{ connections.length === 1 ? 'address' : 'addresses' }}. </template>
            {{ workspace.machines.length ? `${current} of ${workspace.machines.length} ${workspace.machines.length === 1 ? 'computer has' : 'computers have'} the latest profile revision.` : "No computers paired yet." }}
          </p>
          <UiCopyButton class="h-auto min-h-9 max-w-full whitespace-normal" variant="outline" :label="`Copy MCP configuration (${connections.length} ${connections.length === 1 ? 'address' : 'addresses'})`" :value="connectionConfig(connections)" @copy="configCopied(connections)" />
        </div>
      </section>

      <LazyUiModal v-if="verifying" v-model:open="verifying" title="Record a verified direct read" description="Only confirm after a read-only task succeeds through this connection, without Executor.">
        <template #body>
          <div v-if="verification" class="space-y-2 text-sm">
            <p><strong>{{ verification.name }}</strong> · {{ verification.address }}</p>
            <p>Check that the connection used the expected account and permissions for the <strong>{{ verification.profile }}</strong> Executor profile.</p>
          </div>
        </template>
        <template #footer>
          <UiButton variant="ghost" label="Cancel" @click="verifying = false" />
          <UiButton label="Confirm successful read" :loading="savingRead" @click="confirmRead" />
        </template>
      </LazyUiModal>

      <section v-if="!term && !selected" class="flex flex-col gap-3 border-t border-default pt-4 text-sm">
        <details @toggle="moreSetupOpen = ($event.target as HTMLDetailsElement).open">
          <summary class="cursor-pointer font-medium">More ways to add and set up</summary>
          <div v-if="moreSetupOpen" class="mt-3 flex flex-wrap items-center gap-2">
            <ExecutorImport :workspace="workspace" @find="query = $event" @refresh="emit('refresh')" />
            <ReadPreference :workspace="workspace" @refresh="emit('refresh')" />
            <CopyPrompt action="connection" :workspace="workspace" />
            <CopyPrompt v-if="connections.length" action="config" :workspace="workspace" />
          </div>
        </details>
        <details @toggle="diagnosticsOpen = ($event.target as HTMLDetailsElement).open">
          <summary class="cursor-pointer font-medium">Developer tools</summary>
          <ConnectionDiagnostics v-if="diagnosticsOpen" :key="workspace.id + workspace.revision" class="mt-3" :connections="connections" />
        </details>
      </section>

      <section v-if="term && !selected" class="flex flex-col gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <h2 ref="browse" tabindex="-1" class="scroll-mt-20 text-sm font-semibold">{{ hasInventory ? "Other apps" : "Apps" }}</h2>
          <span v-if="catalog" role="status" class="text-xs text-muted tabular-nums">
            <span v-if="pages > 1">{{ (page - 1) * pageSize + 1 }}–{{ Math.min(page * pageSize, matches.length) }} of </span>
            {{ matches.length.toLocaleString("en-US") }}
          </span>
          <select v-if="catalog" v-model="category" aria-label="Filter apps" data-slot="select-trigger" class="ml-auto cursor-pointer sm:w-64 pointer-coarse:min-h-11 pointer-coarse:text-base">
            <option v-for="name in categories" :key="name" :value="name">{{ name === "Direct MCP" ? "Direct connections" : name }}</option>
          </select>
        </div>
        <LoadError v-if="catalogStatus === 'error'" title="App catalog unavailable" label="Retry apps" @retry="emit('loadCatalog')" />
        <p v-else-if="!catalog" role="status" class="text-sm text-muted">Loading apps…</p>
        <div v-else-if="!matches.length" class="flex flex-wrap items-center gap-2 text-sm text-muted">
          <p role="status">{{ hasInventory && filtered.length ? "No other matching apps." : "No matching apps." }}</p>
          <UiButton v-if="category !== 'All categories'" label="Clear filter" variant="link" @click="category = 'All categories'" />
        </div>
        <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-9">
          <button
            v-for="app in suggestions"
            :key="app.id"
            type="button"
            class="everyplace-row group min-h-11 min-w-0 gap-2.5 py-1.5"
            :aria-label="`Add ${app.name} ${app.url ? 'directly' : 'via Executor'}`"
            @click="edit({ app })"
          >
            <span v-if="app.icon !== undefined" class="app-logo" :style="logoStyle(app.icon)" aria-hidden="true" />
            <UiIcon v-else name="i-mingcute-plugin-2-line" />
            <span class="min-w-0 flex-1 wrap-anywhere">{{ app.name }}</span>
            <span class="text-xs font-medium text-dimmed group-hover:text-highlighted">Add</span>
          </button>
        </div>
        <nav v-if="pages > 1" aria-label="App pages" class="flex flex-wrap items-center justify-center gap-2 text-sm tabular-nums">
          <UiButton variant="ghost" icon="i-lucide-chevron-left" aria-label="Previous page" :disabled="page === 1" @click="changePage(page - 1)" />
          <select
            aria-label="Go to page"
            class="min-h-11 cursor-pointer bg-default px-1 pointer-coarse:text-base"
            :value="page"
            @change="changePage(Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="number in pages" :key="number" :value="number">Page {{ number }} of {{ pages }}</option>
          </select>
          <UiButton variant="ghost" icon="i-lucide-chevron-right" aria-label="Next page" :disabled="page === pages" @click="changePage(page + 1)" />
        </nav>
        <UiButton class="self-start" variant="outline" icon="i-lucide-plus" label="Add custom connection" @click="edit()" />
      </section>
    </div>

    <AddConnections v-if="pickerMounted" ref="picker" :term="term" :workspace="workspace" :inventory="inventory" :rows="rows" :catalog="catalog" :catalog-status="catalogStatus"
      @load-catalog="emit('loadCatalog')" @refresh="query = ''; emit('refresh')" />
    <ConnectionEditor v-if="editorMounted" ref="editor" :request="request" :workspace="workspace" :inventory="inventory" :term="term" :panel="panel"
      @refresh="emit('refresh')" @saved="query = ''" />
  </div>
</template>
