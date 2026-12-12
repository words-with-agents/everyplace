<script setup lang="ts">
defineProps<{ title: string }>()
</script>

<template>
  <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
    <h1 tabindex="-1" class="min-w-0 text-2xl font-semibold tracking-tight wrap-anywhere text-highlighted">{{ title }}</h1>
    <div v-if="$slots.default" class="flex flex-wrap items-center gap-2">
      <slot />
    </div>
  </header>
</template>
