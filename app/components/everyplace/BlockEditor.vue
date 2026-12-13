<script setup lang="ts">
const MarkdownEditor = defineAsyncComponent(() => import("vite-hub/ui/markdown-editor").then(m => m.MarkdownEditor))
const content = defineModel<string>({ required: true })
</script>

<template>
  <ClientOnly>
    <MarkdownEditor v-model="content" class="min-h-72 py-4 pr-3 pl-8" />
    <template #fallback><p role="status" class="text-sm text-muted">Opening editor…</p></template>
  </ClientOnly>
</template>
