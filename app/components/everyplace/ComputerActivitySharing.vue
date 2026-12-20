<script setup lang="ts">
import { syncCommand } from "../../utils/action-prompt"
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail; jobs?: boolean }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const kind = computed(() => props.jobs ? "jobs" : "activity")
const command = computed(() => syncCommand(props.jobs ? "jobs" : "library", origin, props.workspace.id, archive))
</script>

<template>
  <details class="space-y-2 text-sm wrap-anywhere text-muted">
    <summary class="w-fit cursor-pointer font-medium text-default">{{ jobs ? "Share fleetjobs" : "Link activity" }}</summary>
    <p v-if="jobs">
      Run this on the paired computer with fleetjobs installed. It shares the queue, recent results, project names
      and seven days of timing and outcome summaries with {{ workspace.name }}. Commands, paths and logs stay local.
      Sharing continues on future syncs with the current CLI.
    </p>
    <p v-else>
      If the sync service is not running, start the watcher below. Run <code>everyplace link pair</code>
      on the computer and open the link in this browser to read live sessions and transcripts.
      Add <code>--send</code> only for trusted devices that may answer questions and send agent messages.
    </p>
    <div class="flex items-center gap-2 rounded-md bg-muted p-2">
      <code class="min-w-0 flex-1 text-xs select-all">{{ command }}</code>
      <CopyButton :key="command" :value="command" :copy-label="`Copy ${kind} command`" />
    </div>
    <p v-if="jobs">To stop sharing and delete this computer’s shared {{ kind }}, replace <code>--share-{{ kind }}</code> with <code>--no-share-{{ kind }}</code> and run it again.</p>
    <p v-else>Run <code>everyplace link off</code> to stop serving activity or <code>everyplace link on</code> to resume.</p>
  </details>
</template>
