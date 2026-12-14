<script setup lang="ts">
const MarkdownEditor = defineAsyncComponent(() => import("vite-hub/ui/markdown-editor").then(m => m.MarkdownEditor))
const content = defineModel<string>({ required: true })
</script>

<template>
  <ClientOnly>
    <MarkdownEditor v-model="content" class="everyplace-editor min-h-72 py-2 pr-2 pl-6" />
    <template #fallback><p role="status" class="text-sm text-muted">Opening editor…</p></template>
  </ClientOnly>
</template>

<style>
.everyplace-editor .tiptap { font-size: var(--text-base); line-height: 1.6; }
.everyplace-editor .tiptap h1 { font-size: var(--text-2xl); }
.everyplace-editor .tiptap h2 { font-size: var(--text-xl); }
.everyplace-editor .tiptap h3 { font-size: var(--text-lg); }
.everyplace-editor .tiptap :is(h4,h5,h6) { font-size: var(--text-base); }
.everyplace-editor .tiptap code { font-size: var(--text-sm); }
</style>
