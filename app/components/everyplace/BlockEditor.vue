<script setup lang="ts">
const emit = defineEmits<{ ready: [], unavailable: [] }>()
const MarkdownEditor = defineAsyncComponent({
  loader: () => import("vite-hub/ui/markdown-editor").then(m => m.MarkdownEditor),
  errorComponent: {
    mounted() { emit("unavailable") },
    render: () => null,
  },
})
const content = defineModel<string>({ required: true })
</script>

<template>
  <p role="status" class="everyplace-editor-note hidden text-sm text-warning">This editor can't save some of this text without changing it. Use Markdown to edit.</p>
  <ClientOnly>
    <MarkdownEditor v-model="content" class="everyplace-editor min-h-72 py-2 pr-2 pl-6">
      <!-- The slot mounts alongside EditorView, after the editor instance exists. -->
      <span hidden @vue:mounted="emit('ready')" />
    </MarkdownEditor>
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
/* The editor locks text it would rewrite. It says so only on its own element, and can change that with each new text. */
.everyplace-editor-note:has(+ .everyplace-editor .tiptap[contenteditable="false"]) { display: block; }
</style>
