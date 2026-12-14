<script setup lang="ts">
import type { WorkspaceDetail } from "../Workspace.vue"
import { useClipboard } from "@vueuse/core"
import { cliPrefix, usageShareCommand } from "../../utils/action-prompt"

const props = defineProps<{ workspace: WorkspaceDetail; open: boolean }>()
const emit = defineEmits<{ refresh: [] }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const cli = cliPrefix(origin, archive)
const { copy, copied, text: copiedText } = useClipboard({ legacy: true })
const commands = [
  { title: "Review local history", command: `${cli} usage` },
  { title: "Share the last 30 days", command: usageShareCommand(origin, props.workspace.id, archive) },
]
const toast = useToast()
const savingAccess = ref(false)
const allowed = ref(props.workspace.agentUsageAccess)
watch(() => props.workspace.agentUsageAccess, enabled => { allowed.value = enabled })

async function changeAccess() {
  savingAccess.value = true
  try {
    const { enabled } = await $fetch<{ enabled: boolean }>(`/api/workspaces/${props.workspace.id}/usage-access`, {
      method: "POST", body: { enabled: !allowed.value },
    })
    allowed.value = enabled
    emit("refresh")
  } catch {
    toast.add({ title: "Couldn't change connector usage access. Try again.", color: "error" })
  } finally {
    savingAccess.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <details :open="open" class="w-full max-w-xl text-sm">
      <summary class="cursor-pointer text-base font-semibold">Usage setup commands</summary>
      <section class="mt-3 space-y-4">
        <div v-for="step in commands" :key="step.title" class="space-y-1">
          <h2 class="font-medium">{{ step.title }}</h2>
          <div class="flex items-center gap-2 rounded-md bg-elevated p-2">
            <code class="min-w-0 flex-1 text-xs wrap-anywhere">{{ step.command }}</code>
            <UiButton size="sm" variant="ghost" :icon="copied && copiedText === step.command ? 'i-lucide-check' : 'i-lucide-copy'" :aria-label="`Copy command to ${step.title.toLowerCase()}`" @click="copy(step.command)" />
          </div>
        </div>
        <p class="text-xs text-muted">Add <code>--usage-days 90</code> to include older totals. This workspace shows up to 90 days of names, counts, errors and timings across all projects, including activity before pairing. Authorized connectors with usage access can read the last 30 days.</p>
      </section>
    </details>

    <section class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-default p-3 text-sm">
      <div class="space-y-1">
        <h2 class="text-base font-semibold">Connector access to usage</h2>
        <p class="text-muted">Allow all your authorized Everyplace connectors to read shared totals, including tool and server names. This does not start uploading from your computers.</p>
        <p v-if="workspace.agentAccess === 'off'" class="text-muted">Library access is off. Enable it on Home before connectors can read usage.</p>
      </div>
      <UiButton variant="outline" :label="allowed ? 'Revoke usage access' : 'Allow usage access'" :loading="savingAccess" :disabled="savingAccess || (!allowed && workspace.agentAccess === 'off')" @click="changeAccess" />
    </section>
  </div>
</template>
