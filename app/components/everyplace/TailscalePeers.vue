<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
import { useClipboard, useTimeAgo } from "@vueuse/core"
import { supportsTailscalePairing, syncCommand, tailscaleWatcherHandoff } from "../../utils/action-prompt"
import type { Machine, TailscalePeer, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machine: Machine }>()
const emit = defineEmits<{ refresh: []; pair: [peer: TailscalePeer] }>()
const toast = useToast()
const { copy, copied } = useClipboard({ legacy: true })
const origin = useRequestURL().origin
const canPairPeers = supportsTailscalePairing(origin)
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const command = computed(() => syncCommand("tailscale", origin, props.workspace.id, archive))
const discovery = computed(() => props.machine.tailscale)
const checked = useTimeAgo(() => discovery.value?.checkedAt ?? 0)
const now = useClock(15_000)
const stale = computed(() => now.value.getTime() - (discovery.value?.checkedAt ?? 0) > 120_000)
const busy = ref(false)

async function toggle() {
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, {
      method: "POST",
      body: { enabled: !discovery.value },
    })
    emit("refresh")
  } catch {
    toast.add({ title: "Couldn't change Tailscale sharing", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="space-y-2 border-t border-default py-4 wrap-anywhere text-xs text-muted">
    <div class="flex flex-wrap items-center gap-2">
      <span v-if="discovery" class="flex items-center gap-1.5 font-medium text-default">
        <UiIcon name="i-lucide-network" />
        Tailscale
      </span>
      <UiButton size="xs" variant="link" class="p-0" :label="discovery ? 'Disconnect' : 'Link Tailscale'" :loading="busy" @click="toggle" />
      <CopyPrompt :action="discovery ? 'disconnect' : 'tailscale'" :workspace="workspace" :machine-id="machine.id" />
    </div>
    <template v-if="discovery">
      <p v-if="!discovery.checkedAt || stale">
        Run this on {{ machine.name }} to share up to 100 computer names and their online status with {{ workspace.name }}.
      </p>
      <p v-else-if="!discovery.peers">Start Tailscale on {{ machine.name }} and sign in.</p>
      <p v-else-if="!discovery.peers.length">No other computers found.</p>
      <p v-if="!discovery.checkedAt || stale">
        {{ tailscaleWatcherHandoff }}
        <a href="https://github.com/words-with-agents/everyplace/blob/main/docs/reference.md#pair-a-computer" class="underline" target="_blank" rel="noopener noreferrer">See how to switch watchers</a>.
      </p>
      <div v-if="!discovery.checkedAt || stale" class="flex items-center gap-2 rounded-lg bg-muted pr-1 pl-2">
        <code class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">{{ command }}</code>
        <UiButton size="sm" variant="ghost" :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'" aria-label="Copy Tailscale sync command" @click="copy(command)" />
      </div>
      <p v-if="discovery.checkedAt">Checked {{ checked }}. Disconnect to erase the list.</p>
      <ul v-if="discovery.peers?.length" class="max-h-60 overflow-y-auto">
        <li v-for="peer in discovery.peers" :key="peer.id" class="flex min-h-9 items-center gap-2">
          <span class="truncate text-sm text-default">{{ peer.name }}</span>
          <span>{{ stale ? "Unknown" : peer.online ? "Online" : "Offline" }}</span>
          <UiButton v-if="canPairPeers && peer.online && !stale" class="ml-auto rounded-full" size="xs" variant="subtle" label="Pair" :aria-label="`Pair ${peer.name}`" @click="emit('pair', peer)" />
        </li>
      </ul>
    </template>
  </div>
</template>
