<script setup lang="ts">
// The computers paired with this workspace, each with what it last reported: revision, free disk and memory, jobs.
import type { Machine, TailscalePeer, WorkspaceDetail } from "../Workspace.vue"
import SyncButton from "./SyncButton.vue"
import PageHeader from "./PageHeader.vue"
import CopyPrompt from "./CopyPrompt.vue"
import JobMap from "./JobMap.vue"
import MachineStatus from "./MachineStatus.vue"
import TailscalePeers from "./TailscalePeers.vue"
import PairModal from "./PairModal.vue"

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const toast = useToast()

const intro = { icon: "i-mingcute-computer-line", text: "Pair your first computer to keep its skills, scripts and instructions in sync." }
const pairing = ref(false)
const target = ref<{ peer: TailscalePeer; source: string }>()
function pair(peer?: TailscalePeer, source = "") {
  target.value = peer ? { peer, source } : undefined
  pairing.value = true
}
const bytes = (value: number | null) => {
  if (value == null) return "–"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let n = value
  let unit = 0
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024
    unit++
  }
  return `${n >= 10 || unit === 0 ? Math.round(n) : n.toFixed(1)} ${units[unit]}`
}

const removing = ref<Machine | null>(null)
const busy = ref(false)
async function changePrimary(id: string) {
  if (busy.value) return
  const previous = props.workspace.primaryMachineId
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/primary`, {
      method: "POST",
      body: { previous, machineId: id === previous ? null : id },
    })
  } catch {
    toast.add({ title: "Couldn't change the primary computer", description: "Review the current selection and try again.", color: "error" })
  } finally {
    try {
      await props.refresh()
    } finally {
      busy.value = false
    }
  }
}

async function remove() {
  if (busy.value || !removing.value) return
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${removing.value.id}`, { method: "DELETE" })
    toast.add({ title: `Removed ${removing.value.name}`, description: "It stops receiving updates from this workspace." })
    removing.value = null
    await props.refresh()
  } catch {
    toast.add({ title: "Couldn't remove the computer", description: "Try again in a moment.", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-8" :class="workspace.machines.length ? 'max-w-3xl' : 'my-auto py-8'">
    <PageHeader title="Computers" :intro="workspace.machines.length ? undefined : intro">
      <SyncButton v-if="workspace.machines.length" :workspace-id="workspace.id" @refresh="refresh" />
      <CopyPrompt action="pair" :workspace="workspace" />
      <UiButton icon="i-lucide-plus" label="Pair computer" @click="pair()" />
    </PageHeader>

    <ul v-if="workspace.machines.length" class="space-y-8">
      <li v-for="machine in workspace.machines" :key="machine.id">
        <div class="grid grid-cols-[auto_1fr_auto] items-center gap-3 md:grid-cols-[auto_1fr_minmax(18rem,40%)_auto]">
          <UiIcon name="i-lucide-monitor" class="text-muted" />
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <p class="truncate font-medium">{{ machine.name }}</p>
              <UiBadge v-if="workspace.primaryMachineId === machine.id" label="Primary" class="rounded-full" />
            </div>
            <MachineStatus class="mt-1" :machine="machine" :revision="workspace.revision" />
          </div>
          <dl class="col-span-full grid grid-cols-3 gap-3 pl-8 md:col-span-1 md:pl-0 text-sm">
            <div>
              <dt class="text-xs text-muted">Revision</dt>
              <dd class="font-mono tabular-nums">{{ machine.revision < 0 ? "–" : `r${machine.revision}` }}</dd>
            </div>
            <div>
              <dt class="text-xs text-muted">Free disk</dt>
              <dd class="tabular-nums">{{ bytes(machine.diskFree) }}</dd>
            </div>
            <div>
              <dt class="text-xs text-muted">Free memory</dt>
              <dd class="tabular-nums">{{ bytes(machine.memoryFree) }}</dd>
            </div>
          </dl>
          <UiButton
            class="col-start-3 row-start-1 md:col-start-4"
            variant="ghost"
            size="sm"
            icon="i-lucide-trash-2"
            :aria-label="`Remove ${machine.name}`"
            :disabled="busy"
            @click="removing = machine"
          />
        </div>
        <div class="mt-2 flex flex-wrap items-center gap-2 pl-8">
          <UiButton
            size="xs" variant="link" class="p-0" :disabled="busy"
            :label="workspace.primaryMachineId === machine.id ? 'Clear primary' : 'Make primary'"
            @click="changePrimary(machine.id)"
          />
          <CopyPrompt :action="workspace.primaryMachineId === machine.id ? 'clear-primary' : 'primary'" :workspace="workspace" :machine-id="machine.id" />
        </div>
        <TailscalePeers :workspace="workspace" :machine="machine" @refresh="refresh()" @pair="pair($event, machine.name)" />
      </li>
    </ul>

    <JobMap :machines="workspace.machines" />

    <PairModal v-model:open="pairing" :target="target" :workspace="workspace" @refresh="refresh()" />

    <UiModal
      :open="!!removing"
      :title="`Remove ${removing?.name}?`"
      description="It keeps the files it already has but stops receiving updates. Pair it again any time."
      @update:open="(value: boolean) => !value && (removing = null)"
    >
      <template #footer>
        <div class="flex w-full flex-wrap justify-end gap-2">
          <CopyPrompt action="unpair" :workspace="workspace" :machine-id="removing?.id" />
          <UiButton class="rounded-full" variant="ghost" label="Keep it" @click="removing = null" />
          <UiButton class="rounded-full" color="error" label="Remove computer" :loading="busy" @click="remove" />
        </div>
      </template>
    </UiModal>
  </div>
</template>
