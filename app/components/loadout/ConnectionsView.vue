<script setup lang="ts">
import { useClipboard } from "@vueuse/core"
import { claudeConnector } from "~~/shared/chat"
import { directServers, searchCatalog, type CatalogApp } from "~/utils/connection-catalog"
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
const filtered = computed(() => connections.value.filter(c => [c.name,host(c.body)].join(" ").toLowerCase().includes(query.value.toLowerCase().trim())))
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
const pageSize = 12
const limit = ref(pageSize)
watch([search, category], () => { limit.value = pageSize })
const suggestions = computed(() => matches.value.slice(0, limit.value).map(app => ({ ...app, url: directServers.get(app.id) })))
const iconFor = (item: Item) => {
  const hostname = host(item.body)
  const direct = [...directServers].find(([, url]) => host(url) === hostname)
  const icon = direct?.[0] ?? catalog.value?.find(app => app.name === item.name)?.icon
  return icon ? `i-simple-icons-${icon}` : "i-lucide-plug"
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

const form = reactive({ open: false, executorApp: "", id: "", version: 0, name: "", url: "" })
const urlError = computed(() => {
  if (!form.url) return ""
  try {
    const url = new URL(form.url)
    if (url.username || url.password) return "Remove credentials before sharing this address."
    if (url.protocol !== "https:") return "Use an https:// address"
    if (form.executorApp && (url.pathname !== "/mcp" || [...url.searchParams.keys()].some(key => key !== "connection" && key !== "elicitation_mode"))) {
      return "Choose Copy MCP URL on your connection in Executor."
    }
    return ""
  } catch {
    return "Enter the full address, starting with https://"
  }
})
function edit(item?: Item, executorApp = "") {
  Object.assign(form, { open: true, executorApp, id: item?.id ?? "", version: item?.version ?? 0, name: item?.name ?? executorApp, url: item?.body ?? "" })
}
async function submit() {
  if (!form.name.trim() || !form.url || urlError.value) return
  if (await save({ id: form.id || undefined, version: form.version, name: form.name.trim(), url: form.url.trim() })) form.open = false
}
const actions = (item: Item) => [
  [
    { label: "Add to Claude", icon: "i-simple-icons-claude", href: claudeConnector(item.name, item.body.trim()), target: "_blank", rel: "noreferrer" },
    { label: "Copy configuration", icon: "i-lucide-copy", onSelect: () => copyConfig([item]) },
    { label: "Edit", icon: "i-lucide-pencil", onSelect: () => edit(item) },
  ],
  [{ label: "Remove", icon: "i-lucide-trash-2", color: "error" as const, onSelect: () => remove(item) }],
]
</script>

<template>
  <div class="flex flex-col gap-8">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div class="min-w-0 flex-1 basis-72">
        <h1 class="text-3xl font-semibold tracking-tight">Connections</h1>
        <p class="mt-1.5 text-sm text-muted">Apps your agent can use through MCP. Addresses sync to every computer in {{ workspace.name }}.</p>
      </div>
      <div class="flex gap-2">
        <UButton
          v-if="connections.length"
          class="rounded-full"
          color="neutral"
          variant="outline"
          icon="i-lucide-copy"
          label="Copy all"
          @click="copyConfig(connections)"
        />
        <UButton class="rounded-full" color="neutral" icon="i-lucide-plus" label="Add connection" @click="edit()" />
      </div>
    </div>

    <section v-if="connections.length" class="flex flex-col gap-3">
      <UInput v-if="connections.length > 3 || query" v-model="query" aria-label="Search connections" placeholder="Search connections" icon="i-lucide-search" />
      <p v-if="!filtered.length" class="text-sm text-muted">No connections match your search.</p>
      <ul v-else class="divide-y divide-default border-t border-default">
        <li v-for="item in filtered" :key="item.id" class="flex items-center gap-4 py-3">
          <span class="grid size-7 shrink-0 place-items-center">
            <UIcon :name="iconFor(item)" class="size-5" />
          </span>
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium">{{ item.name }}</p>
            <p class="truncate font-mono text-xs text-muted">{{ host(item.body) }}</p>
          </div>
          <span class="hidden text-xs text-muted tabular-nums sm:block">
            {{ workspace.machines.length ? `On ${current} of ${workspace.machines.length} computers` : "No computers yet" }}
          </span>
          <UDropdownMenu :items="actions(item)" :content="{ align: 'end' }">
            <UButton
              color="neutral"
              variant="ghost"
              square
              icon="i-lucide-ellipsis"
              :loading="busy === item.id"
              :aria-label="`Options for ${item.name}`"
            />
          </UDropdownMenu>
        </li>
      </ul>
      <p class="text-xs text-dimmed">
        Copy the configuration into your agent, then sign in there if the service asks.
      </p>
    </section>

    <section class="flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold">Browse apps</h2>
        <span v-if="catalog" role="status" class="text-xs text-muted tabular-nums">
          {{ matches.length.toLocaleString("en-US") }} {{ matches.length === 1 ? "app" : "apps" }}
        </span>
      </div>
      <div class="flex flex-col gap-2 sm:flex-row">
        <UInput v-model="search" class="flex-1" type="search" aria-label="Search apps" placeholder="Search apps" icon="i-lucide-search" />
        <USelectMenu v-model="category" aria-label="Filter apps" :items="categories" class="sm:w-64" />
      </div>
      <div v-if="error" class="flex items-center gap-2 text-sm text-muted">
        Couldn’t load the app catalog.
        <UButton label="Try again" color="neutral" variant="link" @click="refresh()" />
      </div>
      <p v-else-if="!catalog" class="text-sm text-muted">Loading apps…</p>
      <p v-else-if="!matches.length" class="text-sm text-muted">No available apps match these filters.</p>
      <div v-else class="grid gap-x-8 sm:grid-cols-2 xl:grid-cols-3">
        <button
          v-for="app in suggestions"
          :key="app.id"
          type="button"
          class="group flex min-w-0 cursor-pointer items-center gap-3 border-b border-default py-3 text-left outline-none transition-colors hover:bg-elevated/40 focus-visible:ring-2 focus-visible:ring-inverted/40 disabled:cursor-wait"
          :disabled="!!busy"
          :aria-label="app.url ? `Add ${app.name} directly via MCP` : `Set up ${app.name} via Executor`"
          @click="app.url ? save({ name: app.name, url: app.url }) : edit(undefined, app.name)"
        >
          <span class="grid size-7 shrink-0 place-items-center">
            <UIcon v-if="app.icon" :name="`i-simple-icons-${app.icon}`" class="size-5" />
            <span v-else class="text-sm font-semibold">{{ app.name.slice(0, 2).toUpperCase() }}</span>
          </span>
          <span class="min-w-0 flex-1">
            <span class="block text-sm font-medium wrap-anywhere">{{ app.name }}</span>
            <span class="block truncate text-xs text-muted">{{ app.url ? "Direct MCP" : "Via Executor" }} · {{ app.category }}</span>
          </span>
          <UIcon
            :name="busy === app.url ? 'i-lucide-loader-circle' : app.url ? 'i-lucide-plus' : 'i-lucide-chevron-right'"
            class="size-4 shrink-0 text-dimmed group-hover:text-highlighted"
            :class="busy === app.url && 'animate-spin'"
          />
        </button>
      </div>
      <UButton
        v-if="matches.length > limit"
        class="self-center rounded-full"
        color="neutral"
        variant="outline"
        label="Show more apps"
        @click="limit += pageSize"
      />
    </section>

    <UModal
      v-model:open="form.open"
      :title="form.executorApp ? `Set up ${form.executorApp} via Executor` : form.id ? `Edit ${form.name}` : 'Add connection'"
      description="Each computer signs in separately. Loadout syncs the server address."
    >
      <template #body>
        <form id="loadout-connection" class="flex flex-col gap-4" @submit.prevent="submit">
          <ol v-if="form.executorApp" class="list-decimal space-y-2 pl-5 text-sm text-muted">
            <li>
              Open <a href="https://app.executor.sh/login" target="_blank" rel="noreferrer" class="text-default underline">Executor</a>
              and go to Apps → Add app → Browse app catalog. Add {{ form.executorApp }} and connect your account if needed.
            </li>
            <li>
              Go to Connections → New connection. Select {{ form.executorApp }}, choose the tools to allow and create the
              <a href="https://executor.sh/docs/mcp/scoped-connections" target="_blank" rel="noreferrer" class="text-default underline">scoped connection</a>.
            </li>
            <li>Choose Copy MCP URL from the connection menu and paste the HTTPS address below.</li>
          </ol>
          <div class="flex flex-col gap-1.5">
            <label for="connection-name" class="text-sm font-medium">Name</label>
            <UInput id="connection-name" v-model="form.name" placeholder="Documentation" :autofocus="!form.executorApp" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="connection-url" class="text-sm font-medium">Server address</label>
            <UInput
              id="connection-url"
              v-model="form.url"
              :autofocus="!!form.executorApp"
              type="url"
              inputmode="url"
              :placeholder="form.executorApp ? 'Paste your Executor MCP URL' : 'https://mcp.example.com/mcp'"
              :ui="{ base: 'font-mono' }"
              :aria-invalid="!!urlError"
            />
            <p v-if="urlError" class="text-xs text-error">{{ urlError }}</p>
            <p v-else class="text-xs text-muted">Every paired computer gets this URL. Leave out tokens and passwords.</p>
          </div>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton class="rounded-full" color="neutral" variant="ghost" label="Cancel" @click="form.open = false" />
          <UButton
            class="rounded-full"
            color="neutral"
            type="submit"
            form="loadout-connection"
            :label="form.id ? 'Save' : 'Add connection'"
            :disabled="!form.name.trim() || !form.url || !!urlError"
            :loading="!!busy"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
