<script setup lang="ts">
import type { HistoryEntry } from "../../../shared/history/types"

defineProps<{
  entry: HistoryEntry
  /** The open rows of the whole list. */
  open: ReadonlySet<string>
  compact?: boolean
  time: string
  actor: string
  /** The computer's name, when the entry names one that is still paired. */
  machine?: string
  removed: boolean
}>()
defineEmits<{ toggle: [id: string] }>()
</script>

<template>
  <li class="border-b border-default">
    <button type="button" class="flex w-full items-baseline justify-between gap-3 py-2.5 text-left" :aria-expanded="open.has(entry.id)" @click="$emit('toggle', entry.id)">
      <span v-if="compact" class="grid w-full min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs md:grid-cols-[auto_7rem_8rem_1fr]">
        <span class="text-muted">{{ time }}</span>
        <span class="truncate">{{ entry.area ?? entry.type }}</span>
        <span class="truncate text-muted">{{ entry.machineId ? machine ?? "Removed" : actor }}</span>
        <span class="wrap-anywhere"><strong v-if="entry.label" class="font-medium">{{ entry.label }}{{ removed ? " (removed)" : "" }} · </strong>{{ entry.text }}</span>
      </span>
      <span v-else class="min-w-0">
        <span v-if="entry.label" class="font-medium" :class="removed ? 'text-muted' : 'text-highlighted'">
          {{ entry.label }}<span v-if="removed" class="font-normal"> (removed)</span>
        </span>
        <span v-if="entry.label" class="text-muted"> · </span>
        <span>{{ entry.text }}</span>
        <span class="block truncate text-xs text-muted">
          {{ actor }}<template v-if="entry.machineId && !entry.actor.startsWith('machine:')"> · {{ machine ?? "A removed computer" }}</template>
        </span>
      </span>
      <span v-if="!compact" class="shrink-0 text-xs text-muted">{{ time }}</span>
    </button>
    <pre v-if="open.has(entry.id)" class="mb-2.5 overflow-x-auto rounded-md bg-muted p-2 text-xs">{{ JSON.stringify({ type: entry.type, data: entry.data }, null, 2) }}</pre>
  </li>
</template>
