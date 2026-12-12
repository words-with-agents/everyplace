<script setup lang="ts">
import { Icon as NuxtIcon } from "#components"

defineProps<{ name: string }>()
</script>

<template>
  <NuxtIcon :name="name" style="width: 1.15em; height: 1.15em" class="shrink-0 align-middle" aria-hidden="true" />
</template>
