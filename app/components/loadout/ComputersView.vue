<script setup lang="ts">
// The computers paired with this workspace, each with what it last reported: revision, free disk and memory, jobs.
import type { Machine, WorkspaceDetail } from "../Workspace.vue"
import JobMap from "./JobMap.vue"
import MachineStatus from "./MachineStatus.vue"
import PairModal from "./PairModal.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()

const pairing = ref(false)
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
    <div class="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 class="text-3xl font-semibold tracking-tight">Computers</h1>
        <p class="mt-1.5 text-sm text-muted">
          Every computer here runs revision {{ workspace.revision }} of {{ workspace.name }}, or catches up when it's back online.
        </p>
      </div>
      <UButton v-if="workspace.machines.length" class="rounded-full" color="neutral" icon="i-lucide-plus" label="Pair computer" @click="pairing = true" />
    </div>

    <div v-if="!workspace.machines.length" class="loadout-empty">
      <UIcon name="i-lucide-monitor-smartphone" class="size-6 text-muted" />
      <p class="font-medium">No computers in {{ workspace.name }} yet</p>
      <p class="max-w-md text-sm text-muted">
        Pair the computers you use with an agent. Each one gets this workspace's skills, connections, scripts and instructions.
      </p>
      <UButton class="rounded-full" color="neutral" icon="i-lucide-plus" label="Pair your first computer" @click="pairing = true" />
    </div>

    <ul v-else class="grid gap-3 md:grid-cols-2">
      <li v-for="machine in workspace.machines" :key="machine.id" class="loadout-card flex flex-col gap-4 p-5">
        <div class="flex items-start gap-3">
          <span class="grid size-10 shrink-0 place-items-center rounded-xl border border-default bg-muted">
            <UIcon name="i-lucide-monitor" class="size-5" />
          </span>
          <div class="min-w-0 flex-1">
            <p class="truncate font-medium">{{ machine.name }}</p>
            <MachineStatus class="mt-1" :machine="machine" :revision="workspace.revision" />
          </div>
          <UButton
            color="neutral"
            variant="ghost"
            square
            size="sm"
            icon="i-lucide-trash-2"
            :aria-label="`Remove ${machine.name}`"
            @click="removing = machine"
          />
        </div>
        <dl class="grid grid-cols-3 gap-3 border-t border-default pt-4 text-sm">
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
      </li>
    </ul>

    <JobMap :machines="workspace.machines" />

    <PairModal v-model:open="pairing" :workspace="workspace" @refresh="emit('refresh')" />

    <UModal
      :open="!!removing"
      :title="`Remove ${removing?.name}?`"
      description="It keeps the files it already has but stops receiving updates. Pair it again any time."
      @update:open="(value: boolean) => !value && (removing = null)"
    >
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton class="rounded-full" color="neutral" variant="ghost" label="Keep it" @click="removing = null" />
          <UButton class="rounded-full" color="error" label="Remove computer" :loading="busy" @click="remove" />
        </div>
      </template>
    </UModal>
  </div>
</template>
