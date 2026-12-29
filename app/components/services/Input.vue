<script setup lang="ts">
import { visibleText, visibleValue } from "~/utils/services"

defineProps<{ input: Record<string, unknown> }>()
</script>

<template>
  <dl v-if="Object.keys(input).length" class="space-y-3 rounded-lg border border-default p-4">
    <div v-for="(value, key) in input" :key="key">
      <dt class="text-xs text-muted">{{ visibleText(String(key)) }}</dt>
      <dd class="whitespace-pre-wrap">{{ visibleValue(value) }}</dd>
    </div>
  </dl>
  <p v-else class="text-muted">Nothing else.</p>
</template>
