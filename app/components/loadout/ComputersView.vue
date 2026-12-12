<script setup lang="ts">
// The computers paired with this workspace, each with what it last reported: revision, free disk and memory, jobs.
import type { Machine, TailscalePeer, WorkspaceDetail } from "../Workspace.vue"
import CopyPrompt from "./CopyPrompt.vue"
import JobMap from "./JobMap.vue"
import MachineStatus from "./MachineStatus.vue"
import TailscalePeers from "./TailscalePeers.vue"
import PairModal from "./PairModal.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()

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
async function remove() {
  if (!removing.value) return
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${removing.value.id}`, { method: "DELETE" })
    toast.add({ title: `Removed ${removing.value.name}`, description: "It stops receiving updates from this workspace." })
    removing.value = null
    emit("refresh")
  } catch {
    toast.add({ title: "Couldn't remove the computer", description: "Try again in a moment.", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="flex flex-col gap-8">
    <header class="flex flex-wrap items-center justify-between gap-4">
      <div class="min-w-0 flex-1 basis-72">
        <h1 class="text-3xl font-semibold tracking-tight">Computers</h1>
        <p v-if="workspace.machines.length" class="mt-1.5 text-sm text-muted">
          Offline computers get the latest changes when they reconnect.
        </p>
        <p v-else class="mt-1.5 text-sm text-muted">
          Pair a computer to sync your skills, connections, scripts and instructions.
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <CopyPrompt action="pair" :workspace="workspace" />
        <UiButton class="rounded-full" icon="i-lucide-plus" label="Pair computer" @click="pair()" />
      </div>
    </header>

    <ul v-if="workspace.machines.length" class="divide-y divide-default border-t border-default">
      <li v-for="machine in workspace.machines" :key="machine.id" class="py-5">
        <div class="grid grid-cols-[auto_1fr_auto] items-center gap-3 md:grid-cols-[auto_1fr_minmax(18rem,40%)_auto]">
          <UiIcon name="i-lucide-monitor" class="text-muted" />
          <div class="min-w-0">
            <p class="truncate font-medium">{{ machine.name }}</p>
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
            @click="removing = machine"
          />
        </div>
        <TailscalePeers :workspace="workspace" :machine="machine" @refresh="emit('refresh')" @pair="pair($event, machine.name)" />
      </li>
    </ul>

    <JobMap :machines="workspace.machines" />

    <PairModal v-model:open="pairing" :target="target" :workspace="workspace" @refresh="emit('refresh')" />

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
