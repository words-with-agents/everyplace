<script setup lang="ts">
withDefaults(defineProps<{
  title?: string
  description?: string
  icon?: string
  tone?: "neutral" | "error"
  size?: "xs" | "sm" | "md"
  variant?: "ghost" | "outline"
}>(), {
  tone: "neutral",
  size: "md",
  variant: "ghost",
})
</script>

<template>
  <div data-slot="empty" :data-size="size" :data-tone="tone" :data-variant="variant">
    <slot>
      <div data-slot="empty-header" :role="tone === 'error' ? 'alert' : 'status'">
        <div v-if="$slots.icon || icon || tone === 'error'" data-slot="empty-media" aria-hidden="true">
          <slot name="icon">
            <UiIcon :name="icon ?? 'i-lucide-circle-alert'" />
          </slot>
        </div>
        <h3 v-if="title" data-slot="empty-title">{{ title }}</h3>
        <p v-if="description" data-slot="empty-description">{{ description }}</p>
      </div>
      <div v-if="$slots.actions" data-slot="empty-content">
        <slot name="actions" />
      </div>
    </slot>
  </div>
</template>
