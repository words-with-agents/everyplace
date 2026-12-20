<script setup lang="ts">
defineProps<{ title: string; description?: string; label?: string; loading?: boolean }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <UiEmpty tone="error" size="sm" :title="title" :description="description">
    <template #actions>
      <UiButton icon="i-lucide-refresh-cw" variant="outline" :label="label ?? 'Try again'" :loading="loading" @click="$emit('retry')" />
    </template>
  </UiEmpty>
</template>
