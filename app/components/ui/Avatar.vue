<script setup lang="ts">
import { Avatar, AvatarFallback, AvatarImage } from "@ui-sdk/vue/avatar"

defineProps<{ src?: string; alt: string; size: "sm" | "lg" }>()
</script>

<template>
  <Avatar class="inline-grid shrink-0 place-items-center overflow-hidden rounded-full bg-elevated font-medium" :class="size === 'lg' ? 'size-10 text-base' : 'size-7 text-xs'">
    <AvatarImage v-if="src" :src="src" :alt="alt" class="size-full object-cover" />
    <AvatarFallback aria-hidden="true">{{ alt.slice(0, 1).toUpperCase() }}</AvatarFallback>
  </Avatar>
</template>
