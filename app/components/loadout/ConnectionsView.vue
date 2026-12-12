<script setup lang="ts">
import { useClipboard } from "@vueuse/core"
import { directServers, logoStyle, searchCatalog, type CatalogApp } from "~/utils/connection-catalog"
import CopyPrompt from "./CopyPrompt.vue"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()
const { copy } = useClipboard({ legacy: true })

const host = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
const connections = computed(() => props.workspace.items.filter((item) => item.kind === "connection"))
const query = ref("")
const filtered = computed(() => connections.value.filter(c => [c.name, host(c.body)].join(" ").toLowerCase().includes(query.value.toLowerCase().trim())))
const current = computed(() => props.workspace.machines.filter((m) => m.revision >= props.workspace.revision).length)

const { data: catalog, error, refresh } = useFetch<CatalogApp[]>("/executor-catalog.json", { server: false, deep: false })
const search = ref("")
const category = ref("All categories")
const categories = computed(() => {
  const values = new Set(catalog.value?.map(app => app.category))
  return ["All categories", "Direct MCP", ...Array.from(values).sort()]
})
const available = computed(() => {
  const names = new Set(connections.value.map(c => c.name))
  const hosts = new Set(connections.value.map(c => host(c.body)))
  return (catalog.value ?? []).filter(app => {
    const url = directServers.get(app.id)
    return !names.has(app.name) && (!url || !hosts.has(host(url)))
  })
})
const matches = computed(() => searchCatalog(available.value, search.value, category.value))
const pageSize = 48
const page = ref(1)
const pages = computed(() => Math.ceil(matches.value.length / pageSize))
watch([search, category], () => { page.value = 1 })
watch(pages, count => { page.value = Math.max(1, Math.min(page.value, count)) })
const suggestions = computed(() => matches.value.slice((page.value - 1) * pageSize, page.value * pageSize))
const browse = useTemplateRef("browse")
function changePage(next: number) {
  page.value = next
  browse.value?.focus({ preventScroll: true })
  browse.value?.scrollIntoView({ block: "start" })
}

function connectedLogo(item: Item) {
  const hostname = host(item.body)
  const direct = [...directServers].find(([, url]) => host(url) === hostname)
  const app = catalog.value?.find(app => direct ? app.id === direct[0] : app.name === item.name)
  return app && logoStyle(app.icon)
}

const busy = ref<string | null>(null)
async function save(entry: { id?: string; version?: number; name: string; url: string }) {
  busy.value = entry.id ?? entry.url
  try {
    await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
      method: "POST",
      body: { ...(entry.id ? { id: entry.id, version: entry.version } : {}), kind: "connection", name: entry.name, body: entry.url, source: "" },
    })
    toast.add({ title: `${entry.id ? "Updated" : "Added"} ${entry.name}`, description: "Copy the configuration into your agent to use it." })
    emit("refresh")
    return true
  } catch (error: unknown) {
    const conflict = (error as { statusCode?: number }).statusCode === 409
    toast.add({ title: conflict ? "Someone changed this connection" : `Couldn't save ${entry.name}`, description: "Try again in a moment.", color: "error" })
    if (conflict) emit("refresh")
    return false
  } finally {
    busy.value = null
  }
}
async function remove(item: Item) {
  busy.value = item.id
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/items/${item.id}`, { method: "DELETE" })
    form.open = false
    toast.add({ title: `Removed ${item.name}` })
    emit("refresh")
  } catch {
    toast.add({ title: `Couldn't remove ${item.name}`, color: "error" })
  } finally {
    busy.value = null
  }
}

// One server's entry, in the shape MCP clients read.
const config = (items: Item[]) =>
  JSON.stringify({ mcpServers: Object.fromEntries(items.map((c) => [c.name, { type: "http", url: c.body }])) }, null, 2)
async function copyConfig(items: Item[]) {
  await copy(config(items))
  toast.add({ title: "Configuration copied", description: "Paste it into any MCP client's settings." })
}

const form = reactive({ open: false, name: "", url: "", removing: false })
const selectedItem = shallowRef<Item>()
const selectedApp = shallowRef<CatalogApp>()
const executorApp = computed(() => selectedApp.value && !directServers.has(selectedApp.value.id) ? selectedApp.value.name : "")
const urlError = computed(() => {
  if (!form.url) return ""
  try {
    const url = new URL(form.url)
    if (url.username || url.password) return "Remove credentials before sharing this address."
    if (url.protocol !== "https:") return "Use an https:// address"
    if (executorApp.value && (url.pathname !== "/mcp" || [...url.searchParams.keys()].some(key => key !== "connection" && key !== "elicitation_mode"))) {
      return "Choose Copy MCP URL on your connection in Executor."
    }
    return ""
  } catch {
    return "Enter the full address, starting with https://"
  }
})
function edit({ item, app, removing = false }: { item?: Item; app?: CatalogApp; removing?: boolean } = {}) {
  selectedItem.value = item
  selectedApp.value = app
  form.name = item?.name ?? app?.name ?? ""
  form.url = item?.body ?? (app && directServers.get(app.id)) ?? ""
  form.removing = removing
  form.open = true
}
async function submit() {
  if (!form.name.trim() || !form.url || urlError.value) return
  if (await save({ id: selectedItem.value?.id, version: selectedItem.value?.version, name: form.name.trim(), url: form.url.trim() })) form.open = false
}
const actions = (item: Item) => [
  [
    { label: "Copy configuration", icon: "i-lucide-copy", onSelect: () => copyConfig([item]) },
    { label: "Edit", icon: "i-lucide-pencil", onSelect: () => edit({ item }) },
  ],
  [{ label: "Remove", icon: "i-lucide-trash-2", color: "error" as const, onSelect: () => edit({ item, removing: true }) }],
]
</script>

<template>
  <div class="flex flex-col gap-8">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div class="min-w-0 flex-1 basis-72">
        <h1 class="text-3xl font-semibold tracking-tight">Connections</h1>
        <p class="mt-1.5 text-sm text-muted">Apps your agent can use through MCP. Addresses sync to every computer in {{ workspace.name }}.</p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <CopyPrompt action="connection" :workspace="workspace" />
        <UiButton icon="i-lucide-plus" label="Add connection" @click="edit()" />
      </div>
    </div>

    <section v-if="connections.length" class="flex flex-col gap-3">
      <UiInput v-if="connections.length > 3 || query" v-model="query" aria-label="Search connections" placeholder="Search connections" icon="i-lucide-search" />
      <p v-if="!filtered.length" class="text-sm text-muted">No connections match your search.</p>
      <ul v-else class="divide-y divide-default border-t border-default">
        <li v-for="item in filtered" :key="item.id" class="flex items-center gap-4 py-3">
          <span class="grid size-7 shrink-0 place-items-center text-sm">
            <span v-if="connectedLogo(item)" class="brand" :style="connectedLogo(item)" aria-hidden="true" />
            <UiIcon v-else name="i-lucide-plug" />
          </span>
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium">{{ item.name }}</p>
            <p class="truncate font-mono text-xs text-muted">{{ host(item.body) }}</p>
          </div>
          <span class="hidden text-xs text-muted tabular-nums sm:block">
            {{ workspace.machines.length ? `On ${current} of ${workspace.machines.length} computers` : "No computers yet" }}
          </span>
          <UiDropdownMenu :items="actions(item)" :content="{ align: 'end' }">
            <UiButton
              variant="ghost"
              icon="i-lucide-ellipsis"
              :loading="busy === item.id"
              :aria-label="`Options for ${item.name}`"
            />
          </UiDropdownMenu>
        </li>
      </ul>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-xs text-muted">Copy the configuration into your agent, then sign in there if the service asks.</p>
        <div class="flex flex-wrap items-center gap-2">
          <CopyPrompt action="config" :workspace="workspace" />
          <UiButton variant="outline" icon="i-lucide-copy" label="Copy all" @click="copyConfig(connections)" />
        </div>
      </div>
    </section>

    <section class="flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 ref="browse" tabindex="-1" class="scroll-mt-20 text-sm font-semibold">Browse apps</h2>
        <span v-if="catalog" role="status" class="text-xs text-muted tabular-nums">
          <span v-if="pages > 1">{{ (page - 1) * pageSize + 1 }}–{{ Math.min(page * pageSize, matches.length) }} of </span>
          {{ matches.length.toLocaleString("en-US") }} {{ matches.length === 1 ? "app" : "apps" }}
        </span>
      </div>
      <div class="flex flex-col gap-2 sm:flex-row">
        <UiInput v-model="search" class="flex-1" type="search" aria-label="Search apps" placeholder="Search apps" icon="i-lucide-search" />
        <select v-model="category" aria-label="Filter apps" data-slot="select-trigger" class="cursor-pointer sm:w-64 pointer-coarse:min-h-11 pointer-coarse:text-base">
          <option v-for="name in categories" :key="name">{{ name }}</option>
        </select>
      </div>
      <div v-if="error" class="flex items-center gap-2 text-sm text-muted">
        Couldn’t load the app catalog.
        <UiButton label="Try again" variant="link" @click="refresh()" />
      </div>
      <p v-else-if="!catalog" class="text-sm text-muted">Loading apps…</p>
      <div v-else-if="!matches.length" class="flex flex-wrap items-center gap-2 text-sm text-muted">
        No available apps match these filters.
        <UiButton label="Clear filters" variant="link" @click="search = ''; category = 'All categories'" />
      </div>
      <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-6">
        <button
          v-for="app in suggestions"
          :key="app.id"
          type="button"
          class="group flex min-h-11 min-w-0 items-center gap-2.5 border-b border-default px-1 py-1.5 text-left text-sm hover:bg-muted active:bg-elevated"
          :aria-label="`Add ${app.name} via ${directServers.has(app.id) ? 'direct MCP' : 'Executor'}`"
          @click="edit({ app })"
        >
          <span class="brand" :style="logoStyle(app.icon)" aria-hidden="true" />
          <span class="min-w-0 flex-1 wrap-anywhere">{{ app.name }}</span>
          <span class="text-xs font-medium text-muted group-hover:text-highlighted">Add</span>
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
    </section>

    <UiModal
      v-model:open="form.open"
      :title="form.removing ? `Remove ${form.name}?` : selectedItem ? `Edit ${selectedItem.name}` : selectedApp ? `Add ${selectedApp.name}` : 'Add connection'"
      :description="form.removing ? `This removes the connection from ${workspace.name} and its paired computers.` : 'Each computer signs in separately. Loadout syncs the server address.'"
    >
      <template v-if="!form.removing" #body>
        <form id="loadout-connection" class="flex flex-col gap-4" @submit.prevent="submit">
          <ol v-if="executorApp" class="list-decimal space-y-2 pl-5 text-sm text-muted">
            <li>
              Open <a href="https://app.executor.sh/login" target="_blank" rel="noreferrer" class="text-default underline">Executor</a>
              and go to Apps → Add app → Browse app catalog. Add {{ executorApp }} and connect your account if needed.
            </li>
            <li>
              Go to Connections → New connection. Select {{ executorApp }}, choose the tools to allow and create the
              <a href="https://executor.sh/docs/mcp/scoped-connections" target="_blank" rel="noreferrer" class="text-default underline">scoped connection</a>.
            </li>
            <li>Choose Copy MCP URL from the connection menu and paste the HTTPS address below.</li>
          </ol>
          <div class="flex flex-col gap-1.5">
            <label for="connection-name" class="text-sm font-medium">Name</label>
            <UiInput id="connection-name" v-model="form.name" placeholder="Documentation" :autofocus="!executorApp" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="connection-url" class="text-sm font-medium">Server address</label>
            <UiInput
              id="connection-url"
              v-model="form.url"
              :autofocus="!!executorApp"
              type="url"
              inputmode="url"
              :placeholder="executorApp ? 'Paste your Executor MCP URL' : 'https://mcp.example.com/mcp'"
              :aria-invalid="!!urlError"
              aria-describedby="connection-hint"
            />
            <p v-if="urlError" id="connection-hint" role="alert" class="flex items-center gap-1 text-xs text-error">
              <UiIcon name="i-lucide-alert-circle" />{{ urlError }}
            </p>
            <p v-else id="connection-hint" class="text-xs text-muted">Every paired computer gets this URL. Leave out tokens and passwords.</p>
          </div>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full flex-wrap items-center justify-end gap-2">
          <div class="mr-auto">
            <CopyPrompt :action="form.removing ? 'remove' : 'connection'" :workspace="workspace" :item="selectedItem" :app-id="selectedApp?.id" />
          </div>
          <UiButton variant="ghost" label="Cancel" @click="form.open = false" />
          <UiButton v-if="form.removing && selectedItem" color="error" label="Remove" :loading="!!busy" @click="remove(selectedItem)" />
          <UiButton
            v-else
            type="submit"
            form="loadout-connection"
            :label="selectedItem ? 'Save' : 'Add connection'"
            :disabled="!form.name.trim() || !form.url || !!urlError"
            :loading="!!busy"
          />
        </div>
      </template>
    </UiModal>
  </div>
</template>

<style scoped>
.brand {
  width: 1em;
  height: 1em;
  flex: none;
  font-size: 1.15em;
  background-repeat: no-repeat;
}
.dark .brand {
  background-color: white;
  border-radius: 0.125rem;
  box-shadow: 0 0 0 2px white;
}
</style>
