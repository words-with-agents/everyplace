<script setup lang="ts">
import type { ComputerLink } from "../../utils/link-sessions"
import { workspaceDestination } from "../../utils/workspace-navigation"
import type { Machine, WorkspaceDetail } from "../Workspace.vue"

const props = withDefaults(defineProps<{ workspace: WorkspaceDetail; machines: Machine[]; links: Map<string, ComputerLink>; what?: string }>(), { what: "sessions" })
const route = useRoute()
const to = computed(() => workspaceDestination(route, "link", props.workspace.id))
const missing = computed(() => props.machines.flatMap(machine => {
  const state = props.links.get(machine.id)
  return state && state !== "live" ? [{ machine, state }] : []
}))
</script>

<template>
  <ul v-if="missing.length" class="space-y-1 text-sm text-muted" :aria-label="`Computers whose ${what} are not shown`">
    <li v-for="{ machine, state } in missing" :key="machine.id">
      <template v-if="state === 'offline'">{{ machine.name }} is offline. Its {{ what }} show when it reconnects.</template>
      <template v-else>
        Pair this browser with {{ machine.name }} to see its {{ what }} live.
        <NuxtLink :to="to" class="text-default underline underline-offset-4">Open Link</NuxtLink>
      </template>
    </li>
  </ul>
</template>
