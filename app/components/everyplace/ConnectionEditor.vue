<script setup lang="ts">
import { connectionUrlError, isLandingfolioMcp, SUPERX_MCP } from "~~/shared/connection-url"
import { connectionHost as host, connectionSetupSource, type ConnectionInventoryApp } from "~/utils/connection-migration"
import type { CatalogApp } from "~/utils/connection-catalog"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import CopyPrompt from "./CopyPrompt.vue"

export type ConnectionRequest = { item?: Item; app?: CatalogApp; removing?: boolean }
const props = defineProps<{
  workspace: WorkspaceDetail
  inventory: ConnectionInventoryApp[]
  request?: ConnectionRequest
  term?: string
  panel?: HTMLElement | null
}>()
const emit = defineEmits<{ refresh: []; saved: [item: Item] }>()
const toast = useToast()
const busy = ref<string | null>(null)
defineExpose({ busy })
async function save(entry: { id?: string; version?: number; name: string; url: string; source?: string }) {
  busy.value = entry.id ?? entry.url
  try {
    const saved = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
      method: "POST",
      body: { ...(entry.id ? { id: entry.id, version: entry.version } : {}), kind: "connection", name: entry.name, body: entry.url, source: entry.source },
    })
    toast.add({ title: `${entry.id ? "Updated" : "Added"} ${entry.name}`, description: "Copy the configuration into your agent to use it." })
    emit("refresh")
    return saved
  } catch (error: unknown) {
    // The server sends the saved version only when someone changed it. A name in use is a 409 too.
    const conflict = !!(error as { data?: { data?: { current?: Item } } }).data?.data?.current
    toast.add({ title: conflict ? "Someone changed this connection" : `Couldn't save ${entry.name}`, description: conflict ? "Try again in a moment." : problemText(error), color: "error" })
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

const form = reactive({ open: false, name: "", url: "", removing: false })
const selectedItem = shallowRef<Item>()
const selectedApp = shallowRef<CatalogApp>()
const advanced = ref(false)
const directApp = computed(() => selectedApp.value?.url)
const fromInventory = computed(() => props.inventory?.some(app => app.slug === selectedApp.value?.id))
const executorApp = computed(() => (directApp.value || selectedApp.value?.customUrl) ? "" : selectedApp.value?.name)
const urlError = computed(() => {
  if (!form.url) return ""
  try {
    const url = new URL(form.url)
    const error = connectionUrlError(url)
    if (error) return error
    if (executorApp.value && (url.pathname !== "/mcp" || [...url.searchParams.keys()].some(key => key !== "connection" && key !== "elicitation_mode"))) {
      return "Choose Copy MCP URL on your connection in Executor."
    }
    return ""
  } catch {
    return "Enter the full address, starting with https://"
  }
})
watch(() => props.request, request => {
  if (!request) { form.open = false; return }
  const { item, app, removing = false } = request
  advanced.value = false
  selectedItem.value = item
  selectedApp.value = app
  form.name = item?.name ?? app?.name ?? ""
  form.url = item?.body ?? app?.url ?? ""
  if (!item && !app) {
    if (/^https?:\/\//i.test(props.term ?? "")) form.url = props.term ?? ""
    else form.name = props.term ?? ""
  }
  form.removing = removing
  form.open = true
}, { immediate: true })
async function submit() {
  if (!form.name.trim() || !form.url || urlError.value) return
  const source = selectedItem.value?.source ?? connectionSetupSource(selectedApp.value, props.inventory)
  const saved = await save({ id: selectedItem.value?.id, version: selectedItem.value?.version, source, name: form.name.trim(), url: form.url.trim() })
  if (saved) {
    form.open = false
    emit("saved", saved)
  }
}
</script>

<template>
  <UiModal
    v-model:open="form.open"
    :fallback-focus="() => panel"
    :title="form.removing ? `Remove ${form.name}?` : selectedItem ? `Edit ${selectedItem.name}` : selectedApp ? `Add ${selectedApp.name}` : 'Add custom connection'"
    :description="form.removing ? `This removes the connection from ${workspace.name} and its paired computers.` : 'Each computer signs in separately. Everyplace syncs the connection address.'"
  >
    <template v-if="!form.removing" #body>
      <form id="everyplace-connection" class="flex flex-col gap-4" @submit.prevent="submit">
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
        <p v-if="directApp" class="text-sm text-muted">
          Add <strong class="text-default">{{ host(form.url) }}</strong> to {{ workspace.name }}.
          <template v-if="fromInventory">Check that this suggested address belongs to your app. Custom apps can share a catalog name.</template>
          <template v-if="form.url === SUPERX_MCP">
            Set the API key in your agent. If you use Add to Claude, keep the public address and choose API key → Authorization: Bearer in Claude. Never put the key in the connection address.
          </template>
          <template v-else-if="!isLandingfolioMcp(form.url)">Sign in when your agent first connects.</template>
        </p>
        <p v-if="isLandingfolioMcp(form.url)" class="text-sm text-muted">
          Get your token from the <a href="https://www.landingfolio.com/mcp" target="_blank" rel="noreferrer" class="text-default underline">Landingfolio dashboard</a>.
          In your MCP client's settings, send it as <code>Authorization: Bearer &lt;token&gt;</code>.
          Keep the token out of the server address and the synced profile.
        </p>
        <button v-if="directApp" type="button" class="self-start text-sm underline" :aria-expanded="advanced" :disabled="!!urlError || !form.name.trim() || !form.url" @click="advanced = !advanced">
          {{ advanced ? "Hide settings" : "Advanced settings" }}
        </button>
        <template v-if="!directApp || advanced">
          <div class="flex flex-col gap-1.5">
            <label for="connection-name" class="text-sm font-medium">Name</label>
            <UiInput id="connection-name" v-model="form.name" placeholder="Documentation" :autofocus="!executorApp && !directApp" />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="connection-url" class="text-sm font-medium">Connection address</label>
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
        </template>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap items-center justify-end gap-2">
        <div v-if="!directApp" class="mr-auto">
          <CopyPrompt :action="form.removing ? 'remove' : 'connection'" :workspace="workspace" :item="selectedItem" :app-id="selectedApp?.id" />
        </div>
        <UiButton variant="ghost" label="Cancel" @click="form.open = false" />
        <UiButton v-if="form.removing && selectedItem" color="error" label="Remove" :loading="!!busy" @click="remove(selectedItem)" />
        <UiButton
          v-else
          type="submit"
          form="everyplace-connection"
          :label="selectedItem ? 'Save' : 'Add connection'"
          :disabled="!form.name.trim() || !form.url || !!urlError"
          :loading="!!busy"
        />
      </div>
    </template>
  </UiModal>
</template>
