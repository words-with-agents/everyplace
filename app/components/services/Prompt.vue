<script setup lang="ts">
import { assistantPrompt } from "~~/shared/chat"

const prompt = assistantPrompt(useRequestURL().origin)
</script>

<template>
  <section class="space-y-3 rounded-lg border border-default p-4 text-sm leading-relaxed">
    <h2 class="text-base font-semibold">Ask your assistant about your own apps</h2>
    <p>Copy this text and paste it in ChatGPT, Claude, Claude Code or Codex. At the end, write what you want to know. Your assistant does the rest with you.</p>
    <UiCopyButton :value="prompt" label="Copy the text" class="min-h-11" />
    <details>
      <summary class="min-h-11 cursor-pointer py-3 text-muted">See the text</summary>
      <p class="whitespace-pre-wrap wrap-anywhere text-muted">{{ prompt }}</p>
    </details>
  </section>
</template>
