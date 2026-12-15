<script setup lang="ts">
import { actionPrompt, migrationPrompt, type PromptContext } from "../../utils/action-prompt"

const props = defineProps<(PromptContext & { importProfile?: never }) | { action: "migrate-from-executor"; importProfile: string }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const prompt = computed(() => props.action === "migrate-from-executor"
  ? migrationPrompt(origin, props.importProfile)
  : actionPrompt(props, origin, archive))
const label = computed(() => props.action === "skill" ? "Copy skill prompt" : "Copy prompt")
</script>

<template>
  <UiTooltip v-slot="{ trigger }" :text="action === 'skill' ? `Paste this into your agent. “${prompt}”` : 'Copy instructions to paste into your agent.'">
    <UiCopyButton
      v-bind="trigger" class="min-w-28 text-sm text-dimmed [--icon-size:1em] hover:text-default" variant="ghost" size="sm"
      :value="prompt" :label="label"
    />
  </UiTooltip>
</template>
