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
    class="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium whitespace-nowrap"
    :class="{
      'border-default': color === 'neutral',
      'bg-muted': color === 'neutral' && variant === 'subtle',
      'border-success/25 bg-success/10 text-success': color === 'success',
      'border-warning/25 bg-warning/10 text-warning': color === 'warning',
    }"
  >
    <UiIcon v-if="icon" :name="icon" />
    <slot>{{ label }}</slot>
  </span>
</template>
