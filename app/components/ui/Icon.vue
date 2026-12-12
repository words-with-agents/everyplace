<script setup lang="ts">
import { Icon as NuxtIcon } from "#components"

defineProps<{ name: string }>()
</script>

<template>
  <NuxtIcon :name="name" style="width: var(--icon-size, 1.15em); height: var(--icon-size, 1.15em)" class="shrink-0 align-middle" aria-hidden="true" />
</template>
