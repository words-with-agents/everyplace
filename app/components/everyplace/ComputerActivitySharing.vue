<script setup lang="ts">
import { useClipboard } from "@vueuse/core"
import { activityShareCommand } from "../../utils/action-prompt"
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const command = computed(() => activityShareCommand(origin, props.workspace.id, archive))
const { copy, copied } = useClipboard({ legacy: true })
</script>

<template>
  <details class="space-y-2 text-[13px] wrap-anywhere text-muted">
    <summary class="w-fit cursor-pointer font-medium text-default">Share activity</summary>
    <p>
      Run this on the paired computer to share 30 days of session times, status and Git project names with {{ workspace.name }}.
      This leaves library sync settings unchanged. Sharing continues on future syncs and lets agents send questions. Conversations stay on the computer.
    </p>
    <div class="flex items-center gap-2 rounded-md bg-muted p-2">
      <code class="min-w-0 flex-1 text-xs select-all">{{ command }}</code>
      <UiButton size="sm" variant="ghost" :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'" aria-label="Copy activity command" @click="copy(command)" />
    </div>
    <p>To stop sharing and delete this computer’s shared activity, replace <code>--share-activity</code> with <code>--no-share-activity</code> and run it again.</p>
  </details>
</template>
