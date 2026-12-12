<script setup lang="ts">
// Connections are MCP servers by URL. The workspace stores the address only; each computer signs in on its own, so no
// credential ever passes through Loadout. Popular servers come first so most people add one in a click.
import { useClipboard } from "@vueuse/core"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()
const { copy } = useClipboard({ legacy: true })

const POPULAR = [
  { name: "GitHub", url: "https://api.githubcopilot.com/mcp/", icon: "i-simple-icons-github", text: "Issues, pull requests and code" },
  { name: "Linear", url: "https://mcp.linear.app/mcp", icon: "i-simple-icons-linear", text: "Issues, projects and cycles" },
  { name: "Notion", url: "https://mcp.notion.com/mcp", icon: "i-simple-icons-notion", text: "Pages and databases" },
  { name: "Sentry", url: "https://mcp.sentry.dev/mcp", icon: "i-simple-icons-sentry", text: "Errors and releases" },
  { name: "Figma", url: "https://mcp.figma.com/mcp", icon: "i-simple-icons-figma", text: "Designs and components" },
  { name: "Stripe", url: "https://mcp.stripe.com", icon: "i-simple-icons-stripe", text: "Payments and customers" },
  { name: "Vercel", url: "https://mcp.vercel.com", icon: "i-simple-icons-vercel", text: "Deployments and logs" },
  { name: "Supabase", url: "https://mcp.supabase.com/mcp", icon: "i-simple-icons-supabase", text: "Database and auth" },
]
const host = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
const iconFor = (url: string) => POPULAR.find((p) => host(p.url) === host(url))?.icon ?? "i-lucide-plug"

const connections = computed(() => props.workspace.items.filter((item) => item.kind === "connection"))
const query = ref("")
const filtered = computed(() => connections.value.filter(c => [c.name,host(c.body)].join(" ").toLowerCase().includes(query.value.toLowerCase().trim())))
const suggestions = computed(() => POPULAR.filter((p) => !connections.value.some((c) => host(c.body) === host(p.url))))
const current = computed(() => props.workspace.machines.filter((m) => m.revision >= props.workspace.revision).length)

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

const form = reactive({ open: false, id: "", version: 0, name: "", url: "" })
const urlError = computed(() => {
  if (!form.url) return ""
  try {
    const url = new URL(form.url)
    if (url.username || url.password) return "Remove credentials before sharing this address."
    return url.protocol === "https:" ? "" : "Use an https:// address"
  } catch {
    return "Enter the full address, starting with https://"
  }
})
function edit(item?: Item) {
  Object.assign(form, { open: true, id: item?.id ?? "", version: item?.version ?? 0, name: item?.name ?? "", url: item?.body ?? "" })
}
async function submit() {
  if (!form.name.trim() || !form.url || urlError.value) return
  if (await save({ id: form.id || undefined, version: form.version, name: form.name.trim(), url: form.url.trim() })) form.open = false
}
const actions = (item: Item) => [
  [
    { label: "Copy configuration", icon: "i-lucide-copy", onSelect: () => copyConfig([item]) },
    { label: "Edit", icon: "i-lucide-pencil", onSelect: () => edit(item) },
  ],
  [{ label: "Remove", icon: "i-lucide-trash-2", color: "error" as const, onSelect: () => remove(item) }],
]
</script>

<template>
  <div class="flex flex-col gap-8">
    <div class="flex flex-wrap items-end justify-between gap-4">
      <div>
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
      <ul v-else class="loadout-card divide-y divide-default">
        <li v-for="item in filtered" :key="item.id" class="flex items-center gap-4 px-5 py-4">
          <span class="grid size-10 shrink-0 place-items-center rounded-xl border border-default bg-muted">
            <UIcon :name="iconFor(item.body)" class="size-5" />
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

    <section v-if="suggestions.length" class="flex flex-col gap-3">
      <div>
        <h2 class="text-sm font-semibold">{{ connections.length ? "Add another" : "Start with an app you use" }}</h2>
        <p v-if="!connections.length" class="mt-0.5 text-sm text-muted">Choose a service to add its address.</p>
      </div>
      <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <button
          v-for="app in suggestions"
          :key="app.url"
          type="button"
          class="loadout-card group flex cursor-pointer items-center gap-3 p-4 text-left outline-none transition-colors hover:bg-elevated/40 focus-visible:ring-2 focus-visible:ring-inverted/40 disabled:cursor-wait"
          :disabled="busy === app.url"
          @click="save({ name: app.name, url: app.url })"
        >
          <span class="grid size-10 shrink-0 place-items-center rounded-xl border border-default bg-muted">
            <UIcon :name="app.icon" class="size-5" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block text-sm font-medium">{{ app.name }}</span>
            <span class="block text-xs text-muted">{{ app.text }}</span>
          </span>
          <UIcon
            :name="busy === app.url ? 'i-lucide-loader-circle' : 'i-lucide-plus'"
            class="size-4 text-dimmed group-hover:text-highlighted"
            :class="busy === app.url && 'animate-spin'"
          />
        </button>
      </div>
    </section>

    <UModal
      v-model:open="form.open"
      :title="form.id ? `Edit ${form.name}` : 'Add connection'"
      description="Any MCP server reachable over https. Sign-in happens on each computer, never here."
    >
      <template #body>
        <form id="loadout-connection" class="flex flex-col gap-4" @submit.prevent="submit">
          <div class="flex flex-col gap-1.5">
            <label for="connection-name" class="text-sm font-medium">Name</label>
            <UInput id="connection-name" v-model="form.name" placeholder="Documentation" autofocus />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="connection-url" class="text-sm font-medium">Server address</label>
            <UInput
              id="connection-url"
              v-model="form.url"
              type="url"
              inputmode="url"
              placeholder="https://mcp.example.com/mcp"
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
