<script setup lang="ts">
// One computer's state in words: online or when it was last seen, and whether it runs the workspace's latest revision.
import { useNow, useTimeAgo } from "@vueuse/core"
import type { Machine } from "../Workspace.vue"

const props = defineProps<{ machine: Machine; revision: number }>()
const now = useNow({ interval: 15_000 })
const online = computed(() => now.value.getTime() - props.machine.lastSeen < 120_000)
const seen = useTimeAgo(() => props.machine.lastSeen)
const sync = computed(() => {
  if (props.machine.conflict) return { label: "Local changes kept", color: "warning" as const }
  if (props.machine.revision < 0) return { label: "Waiting for first sync", color: "neutral" as const }
  if (props.machine.revision >= props.revision) return { label: "Up to date", color: "success" as const }
  return {
    label: online.value ? `Updating to r${props.revision}` : `Catches up on reconnect`,
    color: "warning" as const,
  }
})
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
    <span class="inline-flex items-center gap-1.5">
      <span class="loadout-dot" :data-state="online ? 'online' : 'offline'" />
      {{ online ? "Online" : `Seen ${seen}` }}
    </span>
    <UBadge :label="sync.label" :color="sync.color" variant="subtle" size="sm" class="rounded-full" />
  </span>
</template>
