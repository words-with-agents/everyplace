<script setup lang="ts">
import type { ComputerLink } from "../../utils/link-sessions"
import type { Machine, WorkspaceDetail } from "../Workspace.vue"
import ComputerLinkNote from "./ComputerLinkNote.vue"

defineProps<{ links: Map<string, ComputerLink>; workspace: WorkspaceDetail; machine: Machine }>()
</script>

<template>
  <div class="space-y-2 text-sm text-muted">
    <h2 class="font-medium text-default">Live sessions, jobs and actions</h2>
    <p v-if="links.get(machine.id) === 'live'">
      This browser reads {{ machine.name }}’s sessions, fleetjobs queue and automatic actions straight from the computer:
      30 days of times, status, outcomes and project names. Nothing about them is stored on Everyplace.
      Conversations, commands and detail stay on the computer.
    </p>
    <ComputerLinkNote v-else :key="machine.id" what="sessions, jobs and actions" :workspace="workspace" :machines="[machine]" :links="links" />
  </div>
</template>
