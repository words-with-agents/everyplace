<script setup lang="ts">
import type { WorkspaceDetail } from "../../../shared/workspace"
import { cliPrefix, usageShareCommand } from "../../utils/action-prompt"

const props = defineProps<{ workspace: WorkspaceDetail; open: boolean }>()
const emit = defineEmits<{ refresh: [] }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const cli = cliPrefix(origin, archive)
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
  } catch (error) {
    toast.add({ title: "Couldn't change connector usage access", description: problemText(error), color: "error" })
  } finally {
    savingAccess.value = false
  }
}
</script>

<template>
  <details :open="open" class="w-full max-w-xl text-sm">
    <summary class="cursor-pointer font-medium">Setup and access</summary>
    <section class="mt-3 space-y-4">
      <div v-for="step in commands" :key="step.title" class="space-y-1">
        <h3 class="font-medium">{{ step.title }}</h3>
        <div class="flex items-center gap-2 rounded-md bg-elevated p-2">
          <code class="min-w-0 flex-1 text-xs wrap-anywhere">{{ step.command }}</code>
          <CopyButton :value="step.command" :copy-label="`Copy command to ${step.title.toLowerCase()}`" />
        </div>
      </div>
      <p class="text-xs text-muted">Only daily totals leave your computer. Add <code>--usage-days 90</code> to include older totals. This profile shows up to 90 days of names, counts, errors and timings across all projects, including activity before pairing.</p>
    </section>
    <section class="mt-5 flex flex-wrap items-center justify-between gap-3">
      <div class="space-y-1">
        <h3 class="font-medium">Connector access to usage</h3>
        <p class="text-muted">Lets every connector you authorized read the last 30 days of shared totals, including limitation counts and shared tool and server names. It doesn't start uploading from your computers.</p>
        <p v-if="workspace.agentAccess === 'off'" class="text-muted">Agent access is off for this library. Turn it on in Library settings first.</p>
      </div>
      <UiButton variant="outline" :label="allowed ? 'Revoke usage access' : 'Allow usage access'" :loading="savingAccess" :disabled="savingAccess || (!allowed && workspace.agentAccess === 'off')" @click="changeAccess" />
    </section>
  </details>
</template>
