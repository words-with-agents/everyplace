<script setup lang="ts">
import { useTimeoutFn } from "@vueuse/core"
import skill from "../../../skills/migrate-from-executor/SKILL.md?raw"
import { directServers } from "~/utils/connection-catalog"
import { actionPrompt, type PromptContext } from "../../utils/action-prompt"

const props = defineProps<(PromptContext & { importProfile?: never }) | { action: "migrate-from-executor"; importProfile: string }>()
const copied = ref(false)
const { start: resetCopied } = useTimeoutFn(() => { copied.value = false }, 1500, { immediate: false })
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const manual = ref("")
async function copyPrompt() {
  const prompt = props.action === "migrate-from-executor"
    ? `Help me migrate from Executor to Everyplace. The destination import profile is ${JSON.stringify(props.importProfile)}. The direct MCP options are ${[...directServers.keys()].join(", ")}. Follow this skill.\n\n${skill}`
    : actionPrompt(props, origin, archive)
  try {
    await navigator.clipboard.writeText(prompt)
    copied.value = true
    resetCopied()
  } catch {
    // The browser may deny clipboard access, including in an embedded preview.
    manual.value = prompt
  }
}
</script>

<template>
  <UiButton
    type="button" class="min-w-28 text-[13px] text-dimmed [--icon-size:1em] hover:text-default" variant="ghost" size="sm"
    :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
    :label="copied ? 'Copied' : 'Copy prompt'"
    aria-live="polite" @click="copyPrompt"
  />
  <UiModal v-if="manual" :open="true" title="Copy prompt" description="Clipboard access is blocked. Select and copy the prompt below." @update:open="manual = ''">
    <template #body>
      <textarea class="w-full font-mono text-sm" aria-label="Prompt" rows="9" readonly :value="manual" @focus="($event.target as HTMLTextAreaElement).select()" />
    </template>
  </UiModal>
</template>
