<script setup lang="ts">
import type { Machine, TailscalePeer, WorkspaceDetail } from "../../../shared/workspace"
import type { ComputerLink } from "../../utils/link-sessions"
import { bytes } from "../../utils/computer"
import ComputerAccounts from "./ComputerAccounts.vue"
import ComputerCua from "./ComputerCua.vue"
import ComputerActivitySharing from "./ComputerActivitySharing.vue"
import ComputerDevice from "./ComputerDevice.vue"
import CopyPrompt from "./CopyPrompt.vue"
import TailscalePeers from "./TailscalePeers.vue"

const props = defineProps<{ links: Map<string, ComputerLink>; machine: Machine; workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const emit = defineEmits<{ edit: []; pair: [peer: TailscalePeer] }>()
const toast = useToast()
const primary = computed(() => props.workspace.primaryMachineId === props.machine.id)
const removing = ref(false)
const { busy, changePrimary } = usePrimaryComputer(props)
const { confirmed } = useDecision()
/** Counts the refused changes, because the browser keeps a clicked box as it is until the page draws it again. */
const refused = ref(0)
async function changeScope(skillsOnly: boolean) {
  busy.value = true
  try {
    await confirmed(() => $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, { method: "PATCH", body: { skillsOnly } }))
    await props.refresh()
    toast.add({ title: "Sync settings saved", description: "Changes take effect on the next sync." })
  } catch (error) {
    refused.value++
    toast.add({ title: "Couldn't change sync settings", description: problemText(error), color: "error" })
  } finally {
    busy.value = false
  }
}
async function remove() {
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, { method: "DELETE" })
    toast.add({ title: `Removed ${props.machine.name}`, description: "It stops receiving updates from this profile." })
    removing.value = false
    await props.refresh()
  } catch (error) {
    toast.add({ title: "Couldn't remove the computer", description: problemText(error), color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="text-sm">
    <h1 class="computer-heading">Settings</h1>
    <div class="flex flex-wrap items-center gap-3 border-b border-default py-5">
      <ComputerDevice :icon="machine.icon" class="w-16 shrink-0 max-[661px]:w-11" />
      <span class="min-w-0 font-medium wrap-anywhere">{{ machine.name }}</span>
      <UiButton class="ml-auto" variant="outline" icon="i-lucide-pencil" label="Edit name & icon" @click="emit('edit')" />
    </div>
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-default py-5">
      <div class="min-w-0 flex-[1_1_16rem]">
        <h2 class="text-base font-semibold">Primary computer</h2>
        <p class="mt-1.5 wrap-anywhere text-sm text-muted">Open this computer first in {{ workspace.name }}.</p>
      </div>
      <div class="flex flex-wrap items-center gap-1">
        <CopyPrompt :action="primary ? 'clear-primary' : 'primary'" :workspace="workspace" :machine-id="machine.id" />
        <UiButton variant="outline" :disabled="busy" :label="primary ? 'Clear primary' : 'Make primary'" @click="changePrimary(primary ? null : machine.id)" />
      </div>
    </div>
    <ComputerAccounts :machine="machine" :workspace="workspace" :refresh="refresh" />
    <ComputerCua v-if="!machine.skillsOnly" :key="machine.id" :machine="machine" :workspace="workspace" :refresh="refresh" />
    <label class="flex items-center justify-between gap-3 border-b border-default py-5">
      <span>
        <strong class="text-base font-semibold">Skills only</strong>
        <span class="mt-1.5 block text-muted">
          Sync skills instead of profile MCP connections, instructions, scripts and model settings.
          The next sync removes unchanged files managed by Everyplace. Local edits and previously applied agent preferences stay in place.
        </span>
      </span>
      <UiCheckbox :key="refused" :model-value="machine.skillsOnly" :disabled="busy" @update:model-value="changeScope(!!$event)" />
    </label>
    <dl class="py-2">
      <div class="computer-fact"><dt>Free disk</dt><dd>{{ bytes(machine.diskFree) }}</dd></div>
      <div class="computer-fact"><dt>Free memory</dt><dd>{{ bytes(machine.memoryFree) }}</dd></div>
      <div class="computer-fact"><dt>Revision</dt><dd>{{ machine.revision < 0 ? "—" : `r${machine.revision}` }}</dd></div>
    </dl>
    <ComputerActivitySharing :links="links" :workspace="workspace" :machine="machine" class="border-t border-default py-4" />
    <TailscalePeers :workspace="workspace" :machine="machine" @refresh="refresh()" @pair="emit('pair', $event)" />
    <div class="flex flex-wrap items-center justify-between gap-3 border-t border-default py-5">
      <div>
        <h2 class="text-base font-semibold">Remove computer</h2>
        <p class="mt-1.5 text-sm text-muted">Stops updates and keeps local files.</p>
      </div>
      <UiButton variant="outline" class="text-error" label="Remove" :disabled="busy" @click="removing = true" />
    </div>
    <LazyUiModal
      v-if="removing" v-model:open="removing" :title="`Remove ${machine.name}?`"
      :description="`It keeps the files it already has but stops receiving updates. Pair it again any time.${primary ? ' This profile will have no primary computer.' : ''}`"
    >
      <template #footer>
        <div class="flex w-full flex-wrap justify-end gap-2">
          <CopyPrompt action="unpair" :workspace="workspace" :machine-id="machine.id" />
          <UiButton variant="ghost" label="Keep it" @click="removing = false" />
          <UiButton color="error" label="Remove computer" :loading="busy" @click="remove" />
        </div>
      </template>
    </LazyUiModal>
  </section>
</template>
