<script setup lang="ts">
import { useClipboard } from "@vueuse/core"
import { syncCommand } from "../../utils/action-prompt"
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail; jobs?: boolean }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const kind = computed(() => props.jobs ? "jobs" : "activity")
const command = computed(() => syncCommand(kind.value, origin, props.workspace.id, archive))
const { copy, copied } = useClipboard({ legacy: true })
</script>

<template>
  <details class="space-y-2 text-sm wrap-anywhere text-muted">
    <summary class="w-fit cursor-pointer font-medium text-default">{{ jobs ? "Share fleetjobs" : "Share activity" }}</summary>
    <p v-if="jobs">
      Run this on the paired computer with fleetjobs installed. It shares the queue, recent results, project names
      and seven days of timing and outcome summaries with {{ workspace.name }}. Commands, paths and logs stay local.
      Sharing continues on future syncs with the current CLI.
    </p>
    <p v-else>
      Run this on the paired computer to share 30 days of session times, status and Git project names with {{ workspace.name }}.
      This leaves library sync settings unchanged. Sharing continues on future syncs and lets agents send questions. Conversations stay on the computer.
    </p>
    <div class="flex items-center gap-2 rounded-md bg-muted p-2">
      <code class="min-w-0 flex-1 text-xs select-all">{{ command }}</code>
      <UiButton size="sm" variant="ghost" :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'" :aria-label="`Copy ${kind} command`" @click="copy(command)" />
    </div>
    <p>To stop sharing and delete this computer’s shared {{ kind }}, replace <code>--share-{{ kind }}</code> with <code>--no-share-{{ kind }}</code> and run it again.</p>
  </details>
</template>
