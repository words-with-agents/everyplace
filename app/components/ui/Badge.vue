<script setup lang="ts">
const { color = "neutral", variant = "subtle" } = defineProps<{
  color?: "neutral" | "warning" | "success"
  variant?: "subtle" | "outline"
  size?: "sm"
  icon?: string
  label?: string
}>()
</script>

<template>
  <span
    data-slot="badge"
    :data-tone="color"
    class="inline-flex items-center gap-1 rounded border border-default px-1.5 py-0.5 text-xs font-medium whitespace-nowrap"
    :class="{
      'bg-muted': variant === 'subtle',
      'text-success': color === 'success',
      'text-warning': color === 'warning',
    }"
  >
    <UiIcon v-if="icon" :name="icon" />
    <slot>{{ label }}</slot>
  </span>
</template>
