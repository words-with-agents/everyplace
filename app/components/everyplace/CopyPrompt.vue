<script setup lang="ts">
import { useTimeoutFn } from "@vueuse/core"
import { actionPrompt, migrationPrompt, type PromptContext } from "../../utils/action-prompt"

const props = defineProps<(PromptContext & { importProfile?: never }) | { action: "migrate-from-executor"; importProfile: string }>()
const copied = ref(false)
const { start: resetCopied } = useTimeoutFn(() => { copied.value = false }, 1500, { immediate: false })
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const manual = ref("")
const prompt = computed(() => props.action === "migrate-from-executor"
  ? migrationPrompt(origin, props.importProfile)
  : actionPrompt(props, origin, archive))
const label = computed(() => props.action === "skill" ? "Copy skill prompt" : "Copy prompt")

async function copyPrompt() {
  try {
    await navigator.clipboard.writeText(prompt.value)
    copied.value = true
    resetCopied()
  } catch {
    // The browser may deny clipboard access, including in an embedded preview.
    manual.value = prompt.value
  }
}
</script>

<template>
  <UiTooltip :text="action === 'skill' ? `Paste this into your agent. “${prompt}”` : 'Copy instructions to paste into your agent.'">
    <UiButton
      type="button" class="min-w-28 text-sm text-dimmed [--icon-size:1em] hover:text-default" variant="ghost" size="sm"
      :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
      :label="copied ? 'Copied' : label"
      aria-live="polite" @click="copyPrompt"
    />
  </UiTooltip>
  <UiModal v-if="manual" :open="true" :title="label" description="Clipboard access is blocked. Select and copy the prompt below." @update:open="manual = ''">
    <template #body>
      <textarea class="w-full font-mono text-sm" aria-label="Prompt" rows="4" readonly :value="manual" @focus="($event.target as HTMLTextAreaElement).select()" />
    </template>
  </UiModal>
</template>
