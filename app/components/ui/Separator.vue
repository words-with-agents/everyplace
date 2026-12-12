<script setup lang="ts">
defineProps<{ label: string }>()
</script>

<template>
  <div class="flex items-center gap-3 text-xs text-dimmed before:flex-1 before:border-t before:border-default after:flex-1 after:border-t after:border-default">
    {{ label }}
  </div>
</template>
