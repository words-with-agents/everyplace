<script setup lang="ts">
import { actionPrompt, migrationPrompt, type PromptContext } from "../../utils/action-prompt"

const props = defineProps<(PromptContext & { importProfile?: never; iconOnly?: boolean }) | { action: "migrate-from-executor"; importProfile: string; iconOnly?: boolean }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const prompt = computed(() => props.action === "migrate-from-executor"
  ? migrationPrompt(origin, props.importProfile)
  : actionPrompt(props, origin, archive))
const subjects = {
  home: "profile summary", "create-organization": "organization setup", pair: "pairing",
  primary: "set primary", "clear-primary": "unset primary", unpair: "unpairing",
  tailscale: "Tailscale setup", disconnect: "stop discovery", skill: "skill", "draw-design": "drawing", "fix-design": "fix", import: "skill import",
  refresh: "skill comparison", script: "script", instruction: "instructions", connection: "connection setup",
  config: "MCP configuration", edit: "edit", remove: "removal", usage: "usage summary",
  doctor: "diagnostics", feedback: "feedback", "migrate-from-executor": "Executor migration",
}
const label = computed(() => `Copy ${subjects[props.action]} prompt`)
</script>

<template>
  <UiTooltip v-slot="{ trigger }" :text="`Paste this into your agent. “${prompt}”`">
    <UiCopyButton
      v-bind="trigger" class="h-auto min-h-8 max-w-full text-sm whitespace-normal text-dimmed [--icon-size:1em] hover:text-default" variant="ghost" size="sm"
      :value="prompt" :label="label" :icon-only="iconOnly"
    />
  </UiTooltip>
</template>
