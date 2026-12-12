<script setup lang="ts">
import { Button as ButtonPart } from "@ui-sdk/vue/button"

const { type = "button", size = "md", variant = "solid" } = defineProps<{
  type?: "button" | "submit"
  size?: "xs" | "sm" | "md" | "lg"
  variant?: "solid" | "outline" | "ghost" | "link" | "subtle"
  color?: "error"
  label?: string
  icon?: string
  block?: boolean
  disabled?: boolean
  loading?: boolean
}>()
</script>

<template>
  <ButtonPart
    data-slot="button"
    :data-variant="color === 'error' ? 'destructive' : variant"
    :data-size="size"
    :type="type"
    :disabled="disabled || loading"
    :aria-busy="loading || undefined"
    :class="{ 'w-full': block, 'aspect-square px-0': !label && !$slots.default }"
  >
    <UiIcon v-if="loading" name="i-mingcute-loading-line" class="motion-safe:animate-spin" />
    <UiIcon v-else-if="icon" :name="icon" />
    <slot>{{ label }}</slot>
  </ButtonPart>
</template>
