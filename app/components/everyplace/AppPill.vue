<script setup lang="ts">
import type { CatalogApp } from "~/utils/connection-catalog"
import AppLogo from "./AppLogo.vue"

defineProps<{ app: CatalogApp; selected?: boolean; remove?: boolean; waitLogo?: boolean }>()
</script>

<template>
  <button type="button" class="inline-flex min-w-0 max-w-full items-center gap-2 rounded-full border px-3 py-2 text-sm font-medium hover:bg-elevated"
    :class="selected || remove ? 'border-action text-action' : 'border-default'"
    :aria-label="remove ? 'Remove ' + app.name : app.name" :aria-pressed="selected">
    <AppLogo v-if="app.icon !== undefined" :icon="app.icon" :wait="waitLogo" />
    <UiIcon v-else :name="app.id === ':paste' ? 'i-lucide-clipboard' : app.id === ':file' ? 'i-lucide-file' : 'i-lucide-plug'" />
    <span class="truncate">{{ app.name }}</span>
    <UiIcon :name="remove ? 'i-lucide-x' : selected ? 'i-lucide-check' : 'i-lucide-plus'" class="ml-auto shrink-0" />
  </button>
</template>
