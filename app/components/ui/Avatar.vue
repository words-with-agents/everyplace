<script setup lang="ts">
import { AvatarFallback, AvatarImage, AvatarRoot } from "reka-ui"

defineProps<{ src?: string; alt: string; size: "sm" | "lg" }>()
</script>

<template>
  <AvatarRoot class="inline-grid shrink-0 place-items-center overflow-hidden rounded-full bg-elevated font-medium" :class="size === 'lg' ? 'size-10 text-base' : 'size-7 text-xs'">
    <AvatarImage v-if="src" :src="src" :alt="alt" class="size-full object-cover" />
    <AvatarFallback aria-hidden="true">{{ alt.slice(0, 1).toUpperCase() }}</AvatarFallback>
  </AvatarRoot>
</template>
