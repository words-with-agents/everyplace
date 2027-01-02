<script setup lang="ts">
import { Avatar as UserAvatar } from "unlogo/vue"

defineProps<{ src?: string; alt: string; size: "sm" | "lg" }>()
</script>

<template>
  <UserAvatar
    :src="src"
    :name="alt.slice(0, 1)"
    :alt="alt"
    :size="size === 'lg' ? 40 : 28"
    class="shrink-0 bg-elevated font-medium"
    :class="size === 'lg' ? 'text-base' : 'text-xs'"
  />
</template>
