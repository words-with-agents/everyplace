<script setup lang="ts">
import { chats, chatPrompt, claudeConnector } from "~~/shared/chat"
import AgentAccessSelect from "./AgentAccessSelect.vue"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: WorkspaceDetail; item?: Item }>()
const emit = defineEmits<{ refresh: [] }>()
const destination = ref<keyof typeof chats>()
const origin = useRequestURL().origin
const address = origin + "/mcp"
const toast = useToast()
const entries = computed(() => props.workspace.items.filter(item => item.kind !== "script"))
const selected = ref<string[]>([])
const checked = computed(() => new Set(selected.value))
function check(id: string, on: boolean) {
  if (!on) selected.value = selected.value.filter(other => other !== id)
  else if (!checked.value.has(id)) selected.value = [...selected.value, id]
}
const hydrated = shallowRef(new Map<string, Item>())
const loadError = ref<string | null>(null)
const inFlight = new Map<string, Promise<void>>()
const itemCacheKey = (item: Pick<Item, "id" | "version">) => `${item.id}:${item.version}`

watch(entries, current => {
  if (!hydrated.value.size) return
  const keys = new Set(current.map(itemCacheKey))
  hydrated.value = new Map([...hydrated.value].filter(([key]) => keys.has(key)))
})

const selectedEntries = computed(() =>
  entries.value
    .filter(item => checked.value.has(item.id))
    .map(item => {
      if (!item.bodyDeferred) return item
      return hydrated.value.get(itemCacheKey(item)) ?? item
    }),
)
const pendingDeferred = computed(() => selectedEntries.value.filter(item => item.bodyDeferred))
const promptBlocked = computed(() => pendingDeferred.value.length > 0)
const promptLoading = computed(() => promptBlocked.value && !loadError.value)
const prompt = computed(() => promptBlocked.value ? "" : chatPrompt(selectedEntries.value, origin))
const { copy: write } = useCopy()
const copied = ref("")

async function hydrateSelected() {
  if (import.meta.server || !destination.value) return
  const missing = pendingDeferred.value.filter(item => !hydrated.value.has(itemCacheKey(item)))
  if (!missing.length) {
    loadError.value = null
    return
  }
  loadError.value = null
  const workspaceId = props.workspace.id
  const queue = missing.slice()
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift()!
      const key = itemCacheKey(item)
      let pending = inFlight.get(key)
      if (!pending) {
        pending = $fetch<Item>(`/api/workspaces/${workspaceId}/items/${item.id}`)
          .then(fetched => {
            if (workspaceId !== props.workspace.id || !entries.value.some(entry => itemCacheKey(entry) === key)) return
            if (fetched.version !== item.version) {
              emit("refresh")
              return
            }
            if (fetched.bodyDeferred) throw new Error("Incomplete item body")
            const next = new Map(hydrated.value)
            next.set(key, fetched)
            hydrated.value = next
          })
          .catch((error: unknown) => {
            if (selected.value.includes(item.id)) {
              loadError.value = `Couldn't load the selected items. ${problemText(error)}`
            }
          })
          .finally(() => {
            inFlight.delete(key)
          })
        inFlight.set(key, pending)
      }
      await pending
    }
  })
  await Promise.all(workers)
}

watch(
  () => destination.value
    ? `${destination.value}:${selectedEntries.value.map(item => `${item.id}:${item.version}:${Boolean(item.bodyDeferred)}`).join(",")}`
    : "",
  () => { void hydrateSelected() },
  { immediate: true },
)

function open(chat: keyof typeof chats) {
  selected.value = props.item ? [props.item.id] : []
  copied.value = ""
  loadError.value = null
  destination.value = chat
}
defineExpose({ open })

async function copy(text: string, launch = false) {
  copied.value = ""
  if (!await write(text)) {
    toast.add({ title: "Copy the text manually, then paste it in your chat.", color: "error" })
    return
  }
  copied.value = text
  if (launch && destination.value) window.open(chats[destination.value].url, "_blank", "noopener,noreferrer")
}

function copyPrompt(launch = false) {
  if (promptBlocked.value) return
  return copy(prompt.value, launch)
}
</script>

<template>
  <LazyUiModal v-if="destination" :open="!!destination" :title="`Use in ${destination}`" :description="`Choose what to share from ${workspace.name}. You send the message yourself.`" @update:open="!$event && (destination = undefined)">
    <template #body>
      <div class="space-y-5 text-sm">
        <fieldset v-if="entries.length">
          <legend class="mb-2 font-medium">Include in this chat</legend>
          <div class="max-h-36 overflow-y-auto rounded-lg border border-default">
            <label
              v-for="entry in entries" :key="entry.id" v-memo="[entry.id, entry.name, entry.kind, entry.version, checked.has(entry.id)]"
              class="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted"
            >
              <input type="checkbox" :checked="checked.has(entry.id)" class="size-4 shrink-0 accent-current" :value="entry.id" @change="check(entry.id, ($event.target as HTMLInputElement).checked)" />
              <span class="min-w-0 flex-1 truncate">{{ entry.name }}</span>
              <span class="text-xs text-muted">{{ entry.kind === 'connection' ? 'Name only' : entry.kind + ' · v' + entry.version }}</span>
            </label>
          </div>
        </fieldset>
        <div>
          <label for="everyplace-prompt" class="font-medium">{{ selected.length ? 'Review your prompt' : 'Setup prompt' }}</label>
          <textarea
            id="everyplace-prompt"
            readonly
            :value="promptLoading ? 'Loading selected items…' : prompt"
            class="mt-2 block h-36 w-full resize-y rounded-lg border border-default bg-muted p-3 text-sm leading-relaxed"
            @focus="($event.target as HTMLTextAreaElement).select()"
          />
          <p v-if="loadError && promptBlocked" role="alert" class="mt-2 flex flex-wrap items-center gap-2 text-xs text-error">
            <span>{{ loadError }}</span>
            <UiButton size="xs" variant="outline" label="Retry" @click="hydrateSelected()" />
          </p>
          <p class="mt-2 text-xs text-muted">Check for private details before sharing. Paste into {{ destination }}, review and send. Your provider’s usage limits apply.</p>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <UiButton class="rounded-full" icon="i-lucide-arrow-up-right" :label="`Copy & open ${destination}`" :disabled="promptBlocked" :loading="promptLoading" @click="copyPrompt(true)" />
            <UiButton class="min-w-28 justify-center rounded-full" variant="outline" :label="copied === prompt && !promptBlocked ? 'Copied' : `Copy ${destination} setup prompt`" :disabled="promptBlocked" :loading="promptLoading" @click="copyPrompt()" />
            <a v-if="copied === prompt && !promptBlocked" class="text-xs underline" :href="chats[destination].url" target="_blank" rel="noreferrer">Open chat</a>
          </div>
        </div>
        <details class="border-t border-default pt-4">
          <summary class="cursor-pointer font-medium">Connect for live access</summary>
          <p class="mt-3 text-muted">Read access lets all agents you authorize see skills, instructions, app names and paired computer details in this profile. This includes computer names, online and last-seen status, which computer is primary, skill counts, model routing categories and Doctor reports. Reports include resource readings, instruction file status, memory file counts and MCP registration counts. You can separately allow them to see shared totals on the Usage page. Publishing also lets them create and update skills on every paired computer, request new checks and change profile logos and computer images.</p>
          <AgentAccessSelect class="mt-3" :workspace-id="workspace.id" :access="workspace.agentAccess" @saved="emit('refresh')" />
          <p v-if="workspace.agentAccess === 'off'" class="mt-3 text-muted">Enable access here first. A copied prompt still works while access is off.</p>
          <template v-else>
            <p class="mt-3 text-muted">{{ destination === "Claude" ? "Review the connector and sign in to Everyplace. Choose automatic registration (DCR) if asked." : "If your ChatGPT workspace allows custom plugins, add this MCP address with OAuth, install the plugin and sign in." }}</p>
            <div class="mt-3 flex flex-wrap items-center gap-2">
              <code class="min-w-0 flex-1 break-all text-xs">{{ address }}</code>
              <UiButton size="sm" variant="outline" :label="copied === address ? 'Copied' : 'Copy URL'" @click="copy(address)" />
            </div>
            <a v-if="destination === 'Claude'" class="mt-3 inline-block font-medium underline" :href="claudeConnector('Everyplace', address)" target="_blank" rel="noreferrer">Connect to Claude</a>
          </template>
          <a class="mt-3 block text-xs underline" href="/docs#connect-an-agent" target="_blank" rel="noreferrer">Setup, permissions and limits</a>
        </details>
      </div>
    </template>
  </LazyUiModal>
</template>
