<script setup lang="ts">
import { chats, chatPrompt, claudeConnector } from "~~/shared/chat"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail; item?: Item }>()
const emit = defineEmits<{ refresh: [] }>()
const destination = ref<keyof typeof chats>()
const origin = useRequestURL().origin
const address = origin + "/mcp"
const toast = useToast()
const entries = computed(() => props.workspace.items.filter(item => item.kind !== "script"))
const selected = ref<string[]>([])
const prompt = computed(() => chatPrompt(entries.value.filter(item => selected.value.includes(item.id)), origin))
const copied = ref("")
const busy = ref(false)

function open(chat: keyof typeof chats) {
  selected.value = props.item ? [props.item.id] : []
  copied.value = ""
  destination.value = chat
}
defineExpose({ open })

async function copy(text: string, launch = false) {
  copied.value = ""
  try {
    await navigator.clipboard.writeText(text)
    copied.value = text
    if (launch && destination.value) window.open(chats[destination.value].url, "_blank", "noopener,noreferrer")
  } catch {
    toast.add({ title: "Copy the text manually, then paste it in your chat.", color: "error" })
  }
}

async function changeAccess(event: Event) {
  const select = event.target as HTMLSelectElement
  const access = select.value as WorkspaceDetail["agentAccess"]
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/access`, { method: "POST", body: { access } })
    emit("refresh")
    toast.add({ title: "Agent access saved" })
  } catch {
    select.value = props.workspace.agentAccess
    toast.add({ title: "Couldn't change access. Try again.", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiModal :open="!!destination" :title="`Use in ${destination}`" :description="`Choose what to share from ${workspace.name}. You send the message yourself.`" @update:open="!$event && (destination = undefined)">
    <template #body>
      <div v-if="destination" class="space-y-5 text-sm">
        <fieldset v-if="entries.length">
          <legend class="mb-2 font-medium">Include in this chat</legend>
          <div class="max-h-36 overflow-y-auto rounded-lg border border-default">
            <label v-for="entry in entries" :key="entry.id" class="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted">
              <input v-model="selected" type="checkbox" class="size-4 shrink-0 accent-current" :value="entry.id" />
              <span class="min-w-0 flex-1 truncate">{{ entry.name }}</span>
              <span class="text-xs text-muted">{{ entry.kind === 'connection' ? 'Name only' : entry.kind + ' · v' + entry.version }}</span>
            </label>
          </div>
        </fieldset>
        <div>
          <label for="everyplace-prompt" class="font-medium">{{ selected.length ? 'Review your prompt' : 'Setup prompt' }}</label>
          <textarea id="everyplace-prompt" readonly :value="prompt" class="mt-2 block h-36 w-full resize-y rounded-lg border border-default bg-muted p-3 text-sm leading-relaxed" @focus="($event.target as HTMLTextAreaElement).select()" />
          <p class="mt-2 text-xs text-muted">Check for private details before sharing. Paste into {{ destination }}, review and send. Your provider’s usage limits apply.</p>
          <div class="mt-3 flex flex-wrap items-center gap-2">
            <UiButton class="rounded-full" icon="i-lucide-arrow-up-right" :label="`Copy & open ${destination}`" @click="copy(prompt, true)" />
            <UiButton class="min-w-28 justify-center rounded-full" variant="outline" :label="copied === prompt ? 'Copied' : 'Copy prompt'" @click="copy(prompt)" />
            <a v-if="copied === prompt" class="text-xs underline" :href="chats[destination].url" target="_blank" rel="noreferrer">Open chat</a>
          </div>
        </div>
        <details class="border-t border-default pt-4">
          <summary class="cursor-pointer font-medium">Connect for live access</summary>
          <p class="mt-3 text-muted">Read access lets all agents you authorize see skills, instructions, app names and paired computer details in this workspace. This includes computer names, online and last-seen status, which computer is primary, skill counts, model routing categories and Doctor reports. Reports include resource readings, instruction file status, memory file counts and MCP registration counts. You can separately allow them to see shared totals on the Usage page. Publishing also lets them create and update skills on every paired computer and request new checks.</p>
          <label class="mt-3 flex flex-wrap items-center justify-between gap-2 font-medium">
            Agent access
            <select class="rounded-lg border border-default bg-default px-2 py-1.5" :value="workspace.agentAccess" :disabled="busy" @change="changeAccess">
              <option value="off">Off</option>
              <option value="read">Read only</option>
              <option value="publish">Read and publish</option>
            </select>
          </label>
          <p v-if="workspace.agentAccess === 'off'" class="mt-3 text-muted">Enable access here first. A copied prompt still works while access is off.</p>
          <template v-else>
            <p class="mt-3 text-muted">{{ destination === "Claude" ? "Review the connector and sign in to Everyplace. Choose automatic registration (DCR) if asked." : "If your workspace allows custom plugins, add this MCP address with OAuth, install the plugin and sign in." }}</p>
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
  </UiModal>
</template>
