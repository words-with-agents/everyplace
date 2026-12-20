<script setup lang="ts">
import type { ComputerLink } from "../../utils/link-sessions"
import { syncCommand } from "../../utils/action-prompt"
import type { Machine, WorkspaceDetail } from "../Workspace.vue"
import ComputerLinkNote from "./ComputerLinkNote.vue"

const props = defineProps<{ links: Map<string, ComputerLink>; workspace: WorkspaceDetail; machine?: Machine; jobs?: boolean }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const command = computed(() => syncCommand("jobs", origin, props.workspace.id, archive))
</script>

<template>
  <details v-if="jobs" class="space-y-2 text-sm wrap-anywhere text-muted">
    <summary class="w-fit cursor-pointer font-medium text-default">Share fleetjobs</summary>
    <p>
      Run this on the paired computer with fleetjobs installed. It shares the queue, recent results, project names
      and seven days of timing and outcome summaries with {{ workspace.name }}. Commands, paths and logs stay local.
      Sharing continues on future syncs with the current CLI.
    </p>
    <div class="flex items-center gap-2 rounded-md bg-muted p-2">
      <code class="min-w-0 flex-1 text-xs select-all">{{ command }}</code>
      <CopyButton :key="command" :value="command" copy-label="Copy jobs command" />
    </div>
    <p>To stop sharing and delete this computer’s shared jobs, replace <code>--share-jobs</code> with <code>--no-share-jobs</code> and run it again.</p>
  </details>
  <div v-else-if="machine" class="space-y-2 text-sm text-muted">
    <h2 class="font-medium text-default">Live sessions</h2>
    <p v-if="links.get(machine.id) === 'live'">
      This browser reads {{ machine.name }}’s sessions straight from the computer, 30 days of times, status and project names.
      Nothing about them is stored on Everyplace. Conversations stay on the computer.
    </p>
    <ComputerLinkNote v-else :key="machine.id" :workspace="workspace" :machines="[machine]" :links="links" />
  </div>
</template>
