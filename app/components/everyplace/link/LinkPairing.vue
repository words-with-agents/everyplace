<script setup lang="ts">
// The steps of the pairing in progress, and why it failed.
import type { Pairing } from "../../../composables/useLinkMachines"
import LinkFailureNote from "./LinkFailureNote.vue"

defineProps<{ pairing: Pairing }>()
defineEmits<{ trace: [traceId: string] }>()
const stepIcon = { waiting: "i-mingcute-loading-line", done: "i-lucide-check", failed: "i-lucide-x" } as const
</script>

<template>
  <div class="flex flex-col gap-2 rounded-lg border border-default p-3" aria-live="polite">
    <p class="font-medium">Pairing{{ pairing.label ? ` with ${pairing.label}` : "" }}</p>
    <ol class="flex flex-col gap-1 text-xs">
      <li v-for="step in pairing.steps" :key="step.name" class="flex items-start gap-2">
        <UiIcon
          :name="stepIcon[step.state]" class="mt-0.5 shrink-0"
          :class="{ 'text-muted motion-safe:animate-spin': step.state === 'waiting' && !pairing.failure, 'text-dimmed': step.state === 'waiting' && pairing.failure, 'text-error': step.state === 'failed' }"
        />
        <span :class="step.state === 'waiting' && 'text-muted'">{{ step.name }}<span v-if="step.detail" class="text-muted"> · {{ step.detail }}</span></span>
      </li>
    </ol>
    <LinkFailureNote v-if="pairing.failure" v-bind="pairing.failure" @trace="$emit('trace', $event)" />
  </div>
</template>
