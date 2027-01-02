<script setup lang="ts">
// One computer's state in words: online or when it was last seen, and whether it runs the profile's latest revision.
import { formatTimeAgo } from "@vueuse/core"
import { online, syncStatus } from "../../utils/computer"
import type { Machine } from "../Workspace.vue"

const props = defineProps<{ machine: Machine; revision: number }>()
const now = useClock(15_000)
const connected = computed(() => online(props.machine, now.value))
const seen = computed(() => formatTimeAgo(new Date(props.machine.lastSeen), {}, now.value))
const sync = computed(() => syncStatus(props.machine, props.revision, now.value))
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
    <span class="inline-flex items-center gap-1.5">
      <span class="everyplace-dot" :data-state="connected ? 'online' : 'offline'" />
      {{ connected ? "Online" : `Seen ${seen}` }}
    </span>
    <UiBadge :label="sync.label" :color="sync.color" variant="subtle" size="sm" class="rounded-full" />
  </span>
</template>
