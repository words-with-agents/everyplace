<script lang="ts">
const collator = new Intl.Collator()
</script>

<script setup lang="ts">
import type { View, WorkspaceDetail } from "../../../shared/workspace"
import { viewPath } from "../../../shared/workspace-routes"
import { skillFields } from "../../../shared/skill-fields"
import { logoStyle, type CatalogApp } from "../../utils/connection-catalog"
import { chats } from "~~/shared/chat"
import ChatSetup from "./ChatSetup.vue"
import { connectionRows, indexCatalog, inventoryDisplay } from "../../utils/connection-migration"

const loadPicker = () => import("./AddConnections.vue")
const AddConnections = defineAsyncComponent(loadPicker)

const props = defineProps<{
  workspace: WorkspaceDetail
  views: readonly View[]
  catalog?: CatalogApp[]
  catalogStatus: string
}>()
defineEmits<{ add: [view: View]; loadCatalog: []; refresh: [] }>()
const connections = computed(() => props.workspace.items.filter(item => item.kind === "connection"))
const inventory = computed(() => inventoryDisplay(props.workspace.inventory, connections.value))
const rows = computed(() => connectionRows(connections.value, inventory.value, props.catalog ? indexCatalog(props.catalog) : []))
const picker = useTemplateRef("picker")
const pickerMounted = ref(false)
let pickerApp: string | undefined
async function openPicker(appId?: string) {
  pickerApp = appId
  // Offline, the button stays ready for another try.
  if (!await loadPicker().catch(() => undefined)) return
  pickerMounted.value = true
  picker.value?.open(appId)
}
// The first request loads the picker, which opens once it is in the page.
watch(picker, loaded => loaded?.open(pickerApp))
const chat = useTemplateRef("chat")
const chatItems = [(Object.keys(chats) as (keyof typeof chats)[]).map(name => ({ label: name, icon: chats[name].icon, onSelect: () => chat.value?.open(name) }))]
const route = useRoute()
const router = useRouter()
const limit = 24
const expanded = ref(new Set<string>())
const input = useTemplateRef("input")
const query = ref(typeof route.query.search === "string" ? route.query.search : "")
const searching = ref(!!query.value)
const icons = {
  connections: "i-mingcute-plugin-2-line", skills: "i-lucide-book-open",
  instructions: "i-lucide-file-text", scripts: "i-lucide-terminal",
}
type Kind = keyof typeof icons
type Plugin = { name: string; detail: string; view: Kind; item?: string; appId?: string; icon?: number; issue?: boolean }
const cards = computed(() => {
  const list: Plugin[] = []
  for (const row of rows.value) {
    const item = row.items[0]
    const app = row.app
    const issue = app?.status === "attention" ? "Check account sign-in"
      : !item ? "Finish setting up this connection" : app?.status === "pending" ? "Verify this connection" : ""
    list.push({
      name: app?.name ?? item!.name, view: "connections", item: item?.id, appId: item ? undefined : app?.slug,
      icon: row.icon, issue: !!issue, detail: issue || row.setup?.category || (item && URL.parse(item.body)?.host) || "Connection",
    })
  }
  for (const item of props.workspace.items) {
    if (item.kind === "connection") continue
    const view = item.kind === "skill" ? "skills" : item.kind === "script" ? "scripts" : "instructions"
    const detail = item.kind === "skill" ? skillFields(item.body).description : ""
    list.push({ name: item.name, view, item: item.id, detail: detail || (view === "scripts" ? "Script" : view === "skills" ? "Skill" : "Instructions") + " · v" + item.version })
  }
  return list.filter(card => props.views.includes(card.view)).sort((a, b) => collator.compare(a.name, b.name))
})
const matching = computed(() => {
  const term = query.value.trim().toLowerCase()
  return cards.value.filter(card => (card.name + " " + card.detail).toLowerCase().includes(term))
})
const groups = computed(() => [
  { id: "connections", name: "Connections", add: "connections", list: matching.value.filter(card => card.view === "connections") },
  { id: "instructions", name: "Instructions", add: props.views.includes("instructions") ? "instructions" : "scripts", list: matching.value.filter(card => card.view === "instructions" || card.view === "scripts") },
  { id: "skills", name: "Skills", add: "add-skill", list: matching.value.filter(card => card.view === "skills") },
] as const)
const tabs = computed(() => groups.value.filter(group => props.views.includes(group.id) || group.list.length))
const tab = computed(() => tabs.value.find(group => group.id === route.query.tab)?.id ?? "all")
const showAll = ref(false)
const simple = computed(() => !showAll.value && !searching.value && tab.value === "all" && props.workspace.machines.length <= 1
  && props.views.includes("connections") && props.workspace.items.every(item => item.kind === "connection") && rows.value.length <= limit)
const sections = computed(() => tabs.value.filter(group => !simple.value || group.id === "connections").filter(group => tab.value === "all" || tab.value === group.id).flatMap(group => {
  const attention = group.list.filter(card => card.issue)
  return [
    ...attention.length ? [{ id: "attention", name: "Needs you", list: attention, add: undefined }] : [],
    { ...group, name: group.id === "instructions" ? "Instructions and settings" : group.name, list: group.list.filter(card => !card.issue) },
  ]
}).filter(section => section.list.length || !query.value.trim()))

watch(query, search => {
  void router.replace({ path: route.path, query: { ...route.query, search: search || undefined } })
})
function select(id?: string) {
  void router.replace({ path: route.path, query: { ...route.query, tab: id } })
}
async function search() {
  searching.value = true
  await nextTick()
  input.value?.focus()
}
</script>

<template>
  <div>
    <h1 :class="simple ? 'text-2xl font-semibold tracking-tight' : 'sr-only'">Library</h1>
    <div v-if="!simple" class="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-(--canvas) py-2 after:absolute after:inset-x-0 after:top-full after:h-4 after:bg-linear-to-b after:from-(--canvas) after:to-transparent after:pointer-events-none">
      <div class="everyplace-segment max-w-full overflow-x-auto [&>button]:flex [&>button]:items-center [&>button]:gap-1.5 [&>button]:max-sm:px-2 [&>button]:max-sm:text-xs" role="group" aria-label="Library types">
        <button type="button" :aria-pressed="tab === 'all'" @click="select()"><UiIcon name="i-lucide-layout-grid" class="max-sm:hidden" />All</button>
        <button v-for="group in tabs" :key="group.id" type="button" :aria-pressed="tab === group.id" @click="select(group.id)">
          <UiIcon :name="icons[group.id]" class="max-sm:hidden" />{{ group.name }}<span class="everyplace-count max-sm:hidden">{{ group.list.length }}</span>
        </button>
      </div>
      <div class="ml-auto flex items-center">
        <UiDeferredMenu v-slot="{ trigger }" :items="chatItems" :content="{ align: 'end' }">
          <UiButton v-bind="trigger" variant="ghost" label="Use in a chat" />
        </UiDeferredMenu>
        <a href="/catalog" class="inline-flex min-h-11 items-center px-3 text-sm font-medium hover:text-action">Catalog</a>
        <UiButton variant="ghost" icon="i-lucide-search" aria-label="Search library" @click="search" />
        <input v-if="searching" ref="input" v-model="query" type="search" aria-label="Search library" placeholder="Search library" class="w-44 rounded-lg bg-elevated px-3 py-2 text-sm" @blur="searching = !!query" @keydown.esc="query = ''; searching = false">
      </div>
    </div>
    <section v-for="section in sections" :key="section.id" class="mt-8 flex flex-col gap-3">
      <h2 class="flex items-center gap-2 text-sm font-medium text-muted">
        {{ section.name }}
        <UiButton v-if="section.add && views.includes(section.add)" class="ml-auto" size="sm" variant="ghost" icon="i-lucide-plus" :aria-label="'Add to ' + section.name" @click="section.add === 'connections' ? openPicker() : $emit('add', section.add)" />
      </h2>
      <p v-if="simple && !rows.length" class="text-sm text-muted">No connections yet.</p>
      <div class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3">
        <div v-for="card in section.list.slice(0, expanded.has(section.id) ? undefined : limit)" :key="card.item ?? card.appId" class="flex min-w-0 items-center rounded-xl hover:bg-elevated">
          <NuxtLink
            :to="router.resolve({ path: viewPath(card.view), query: { workspace: workspace.id, item: card.item, appId: card.appId } }).href"
            class="flex min-w-0 flex-1 items-center gap-3 rounded-xl p-3 no-underline!">
            <span class="grid size-10 shrink-0 place-items-center rounded-lg bg-elevated">
              <span v-if="card.icon !== undefined" class="app-logo" :style="logoStyle(card.icon)" />
              <UiIcon v-else :name="icons[card.view]" class="size-5" />
            </span>
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm font-medium">{{ card.name }}</span>
              <span class="block truncate text-xs" :class="card.issue ? 'text-action' : 'text-muted'">{{ card.detail }}</span>
            </span>
            <UiIcon v-if="card.item" name="i-lucide-settings" class="shrink-0 text-muted" />
          </NuxtLink>
          <UiButton v-if="card.appId" variant="ghost" icon="i-lucide-plus" :aria-label="'Add ' + card.name" aria-haspopup="dialog" @click="openPicker(card.appId)" />
        </div>
      </div>
      <UiButton v-if="section.list.length > limit && !expanded.has(section.id)" variant="ghost" class="self-start" icon="i-lucide-chevron-down" :label="'Show ' + (section.list.length - limit) + ' more'" @click="expanded.add(section.id)" />
    </section>
    <div v-if="simple" class="mt-6 flex flex-wrap">
      <UiButton variant="ghost" label="Show all library types" @click="showAll = true" />
      <UiDeferredMenu v-slot="{ trigger }" :items="chatItems" :content="{ align: 'start' }">
        <UiButton v-bind="trigger" variant="ghost" label="Use in a chat" />
      </UiDeferredMenu>
    </div>
    <AddConnections v-if="pickerMounted" ref="picker" :workspace="workspace" :inventory="inventory" :rows="rows" :catalog="catalog" :catalog-status="catalogStatus"
      @load-catalog="$emit('loadCatalog')" @refresh="$emit('refresh')" />
    <ChatSetup ref="chat" :workspace="workspace" @refresh="$emit('refresh')" />
    <p v-if="!sections.length" class="mt-8 text-sm text-muted">Nothing in your library matches “{{ query }}”.</p>
  </div>
</template>
