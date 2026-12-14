<script setup lang="ts">
import { useClipboard, useTimeAgo } from "@vueuse/core"
import type { WorkspaceDetail } from "../Workspace.vue"
import TeleproxyEndpoint from "./TeleproxyEndpoint.vue"
import { cliPrefix } from "../../utils/action-prompt"

const props = defineProps<{ workspace: WorkspaceDetail; hasReader?: boolean; refresh: () => Promise<void> }>()
const emit = defineEmits<{ computers: []; readerChanged: [] }>()
const { busy, changePrimary } = usePrimaryComputer(props)
const primary = computed(() => props.workspace.machines.find(m => m.id === props.workspace.primaryMachineId))
const seen = useTimeAgo(() => primary.value?.lastSeen ?? 0)
const origin = useRequestURL().origin
const { everyplaceCliArchive } = useRuntimeConfig().public
const { copy, copied, text } = useClipboard({ legacy: true })
const providers = [
  { id: "claude", label: "Claude Code", icon: "i-simple-icons-claude" },
  { id: "codex", label: "Codex", icon: "i-simple-icons-openai" },
]
const command = (provider: string) => `${cliPrefix(origin, everyplaceCliArchive)} teleproxy login ${provider} --machine ${primary.value?.id}`
const allowResets = ref(false)
const share = computed(() => `${cliPrefix(origin, everyplaceCliArchive)} teleproxy share --machine ${primary.value?.id} --watch${allowResets.value ? " --allow-resets" : ""}`)
watch(() => primary.value?.id, () => { allowResets.value = false })
const token = ref<string | null>(null)
const changing = ref(false)
const toast = useToast()
async function changeReader(action: "create" | "revoke") {
  changing.value = true
  try {
    const result = await $fetch(`/api/workspaces/${props.workspace.id}/teleproxy-reader`, { method: "POST", body: { action } })
    token.value = result.token
  } catch {
    toast.add({ title: "Couldn't update the read key. Check your connection and try again.", color: "error" })
  } finally {
    changing.value = false
    emit("readerChanged")
  }
}
</script>

<template>
  <div class="flex max-w-2xl flex-col gap-8">
    <section class="space-y-3">
      <div class="flex items-center justify-between">
        <h2 class="font-medium">Primary server</h2>
        <UiButton label="Computers" size="sm" variant="outline" icon="i-lucide-monitor" @click="$emit('computers')" />
      </div>
      <p v-if="!workspace.machines.length" class="text-sm text-muted">
        Pair the computer that runs your proxy in Computers. Then choose it here to add accounts.
      </p>
      <template v-else>
        <p class="text-sm text-muted">
          Choose the computer running the proxy. This also sets the workspace primary. Changing it leaves the service and accounts on the original computer.
        </p>
        <select
          aria-label="Primary server" data-slot="select-trigger" class="w-full cursor-pointer pointer-coarse:min-h-11"
          :value="workspace.primaryMachineId ?? ''" :disabled="busy"
          @change="changePrimary(($event.target as HTMLSelectElement).value || null)"
        >
          <option value="">No primary server</option>
          <option v-for="machine in workspace.machines" :key="machine.id" :value="machine.id">{{ machine.name }}</option>
        </select>
        <p v-if="primary" class="text-xs text-muted">Computer last seen {{ seen }}. This shows Everyplace sync activity only.</p>
      </template>
    </section>

    <TeleproxyEndpoint v-if="primary" :key="primary.id" :workspace-id="workspace.id" :machine="primary" />

    <section v-if="primary" class="space-y-3 text-sm">
      <h2 class="font-medium">Account reporting</h2>
      <p class="text-muted">
        On {{ primary.name }}, set <code class="wrap-anywhere">EVERYPLACE_TELEPROXY_KEY_FILE</code> to the path of the local proxy management key file.
        Run this command to share limits, saved reset counts and recent request counts every five minutes.
        Anthropic API keys configured in the proxy's YAML file are not reported.
        Set a proxy account note like <code>alias: Studio</code> to replace its generated name.
      </p>
      <label class="flex items-center gap-2">
        <input v-model="allowResets" type="checkbox" />
        Allow confirmed Codex resets from this workspace
      </label>
      <code class="block rounded-md bg-muted p-3 text-xs wrap-anywhere">{{ share }}</code>
      <UiButton :label="copied && text === share ? 'Copied' : 'Copy reporting command'" variant="outline" size="sm" icon="i-lucide-copy" :disabled="!everyplaceCliArchive || busy" @click="copy(share)" />
    </section>

    <section class="space-y-3 text-sm">
      <h2 class="font-medium">Read-only API</h2>
      <p class="text-muted">Give an app access to this workspace’s account aliases, limits and activity. It can’t apply resets. Send the key as a Bearer token.</p>
      <code class="block rounded-md bg-muted p-3 text-xs wrap-anywhere">{{ origin }}/api/teleproxy/v1/summary</code>
      <div v-if="token" class="space-y-2">
        <p>Copy this key now. You won’t see it again.</p>
        <UiButton :label="copied && text === token ? 'Copied' : 'Copy read key'" size="sm" icon="i-lucide-copy" @click="copy(token)" />
      </div>
      <UiButton v-if="hasReader || token" label="Revoke read key" size="sm" variant="outline" :loading="changing" @click="changeReader('revoke')" />
      <UiButton v-else label="Create read key" size="sm" variant="outline" :loading="changing" :disabled="hasReader === undefined" @click="changeReader('create')" />
    </section>

    <section class="space-y-3">
      <h2 class="font-medium">OAuth accounts</h2>
      <p v-if="primary" class="text-sm text-muted wrap-anywhere">
        Run a command in a private terminal on <strong>{{ primary.name }}</strong>. Follow the link there and choose an account.
        Repeat to add another account. Credentials stay on that server.
      </p>
      <p v-else class="text-sm text-muted">Choose a primary server to get the sign-in commands.</p>
      <p v-if="primary && !everyplaceCliArchive" class="text-sm text-muted">The CLI archive is not available on this deployment.</p>
      <ul class="divide-y divide-default">
        <li v-for="provider in providers" :key="provider.id" class="flex flex-wrap items-center gap-3 py-3">
          <UiIcon :name="provider.icon" class="text-lg" />
          <span class="flex-1 text-sm font-medium">{{ provider.label }}</span>
          <UiButton
            :disabled="!primary || !everyplaceCliArchive || busy" variant="outline" size="sm" icon="i-lucide-copy"
            :label="copied && text === command(provider.id) ? 'Copied' : 'Copy command'"
            :aria-label="`Copy ${provider.label} sign-in command`" @click="copy(command(provider.id))"
          />
        </li>
      </ul>
      <details v-if="primary" class="text-sm">
        <summary class="cursor-pointer font-medium">Where do I sign in?</summary>
        <div class="mt-3 space-y-2 text-muted">
          <p>On the primary server, open <code class="wrap-anywhere">http://127.0.0.1:8317/management.html#/oauth</code> and choose Claude Code or Codex. The proxy must have a management key configured, but the panel does not need an Everyplace key file. Enter the key only in the proxy panel.</p>
          <p>For a remote server, forward its loopback port 8317 over SSH to reach the panel. If the browser's loopback callback fails to load, submit the full callback URL only in the same proxy panel.</p>
          <p>Direct sign-in from the terminal requires a stable 8.x service from 8.1.23 onward and <code class="wrap-anywhere">EVERYPLACE_TELEPROXY_KEY_FILE</code> on the server.</p>
        </div>
      </details>
    </section>
  </div>
</template>
