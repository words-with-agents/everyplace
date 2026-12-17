<script setup lang="ts">
// A failure as the page reports it everywhere: what happened, its stable code, and the trace to open.
import { failureWords } from "../../../utils/link-status"

defineProps<{ code: string, message?: string, traceId?: string | null }>()
defineEmits<{ trace: [traceId: string] }>()
</script>

<template>
  <p role="alert" class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
    <span class="text-error">{{ failureWords(code, message) }}</span>
    <code class="font-mono text-error">{{ code }}</code>
    <button v-if="traceId" type="button" class="font-mono text-muted underline decoration-dotted underline-offset-2 hover:text-default" :aria-label="`Open trace ${traceId}`" @click="$emit('trace', traceId)">
      {{ traceId.slice(0, 8) }}
    </button>
  </p>
</template>
