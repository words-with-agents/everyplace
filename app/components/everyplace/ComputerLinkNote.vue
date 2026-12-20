<script setup lang="ts">
import type { ComputerLink } from "../../utils/link-sessions"
import type { Machine, WorkspaceDetail } from "../Workspace.vue"
import ComputerLinkPair from "./ComputerLinkPair.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machines: Machine[]; links: Map<string, ComputerLink> }>()
const missing = computed(() => props.machines.flatMap(machine => {
  const state = props.links.get(machine.id)
  return state && state !== "live" ? [{ machine, state }] : []
}))
</script>

<template>
  <div v-if="missing.length" class="text-sm text-muted">
    <ul class="space-y-1" aria-label="Computers whose sessions are not shown">
      <li v-for="{ machine, state } in missing" :key="machine.id">
        <template v-if="state === 'offline'">{{ machine.name }} is offline. Its sessions show when it reconnects.</template>
        <template v-else>Pair this browser with {{ machine.name }} to see its sessions live.</template>
      </li>
    </ul>
    <ComputerLinkPair v-if="missing.some(({ state }) => state === 'unpaired')" :workspace="workspace" />
  </div>
</template>
