<script setup lang="ts">
defineProps<{ label: string }>()
</script>

<template>
  <label class="flex flex-col gap-1.5">
    <span class="text-sm font-medium">{{ label }}</span>
    <slot />
  </label>
</template>
