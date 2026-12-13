<script setup lang="ts">
import { useIntervalFn } from "@vueuse/core"
import type { Item, Machine, WorkspaceDetail } from "../Workspace.vue"
import MachineStatus from "./MachineStatus.vue"

const props = defineProps<{ item: Item; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()
const now = useClock(15_000)
const isOnline = (machine: Machine) => now.value.getTime() - machine.lastSeen < 120_000
const agents = [
  { id: "codex", name: "Codex", icon: "i-simple-icons-openai", hint: "Uses ~/.agents/skills, shared with other compatible agents." },
  { id: "claude", name: "Claude Code", icon: "i-simple-icons-claudecode", hint: "Uses ~/.claude/skills." },
] as const
type Agent = typeof agents[number]["id"]
interface Change {
  agent: Agent
  enabled: boolean
  revision?: number
  done?: boolean
}
const changes = reactive(new Map<string, Change>())
const timers = new Map<string, ReturnType<typeof setTimeout>>()
function clear(id: string) {
  clearTimeout(timers.get(id))
  timers.delete(id)
  changes.delete(id)
}
onBeforeUnmount(() => changes.forEach((_, id) => clear(id)))

function supportsSkill(machine: Machine) {
  return machine.skillTargets && (machine.skillFiles || !Object.keys(props.item.files ?? {}).length)
}
function enabled(machine: Machine, agent: Agent) {
  const change = changes.get(machine.id)
  if (change?.agent === agent && (change.revision === undefined || props.workspace.revision < change.revision)) return change.enabled
  return !machine.exclusions.some(e => e.itemId === props.item.id && e.agent === agent)
}
async function update(machine: Machine, agent: Agent, value: boolean) {
  clear(machine.id)
  changes.set(machine.id, { agent, enabled: value })
  try {
    const { revision } = await $fetch<{ revision: number }>(`/api/workspaces/${props.workspace.id}/machines/${machine.id}/skills`, {
      method: "POST", body: { itemId: props.item.id, agent, enabled: value },
    })
    const change = changes.get(machine.id)
    if (change) change.revision = revision
  } catch {
    clear(machine.id)
    toast.add({ title: "Couldn't save the computer settings", description: "Try again in a moment.", color: "error" })
  }
  emit("refresh")
}

const { pause, resume } = useIntervalFn(() => emit("refresh"), 2500, { immediate: false })
watchEffect(() => {
  let waiting = false
  for (const [id, change] of changes) {
    if (change.revision === undefined || change.done) continue
    const machine = props.workspace.machines.find(m => m.id === id)
    if (!machine || machine.conflict || !supportsSkill(machine)) clear(id)
    else if (machine.revision >= change.revision) {
      if (enabled(machine, change.agent) !== change.enabled) clear(id)
      else {
        change.done = true
        timers.set(id, setTimeout(() => clear(id), 2500))
      }
    } else if (isOnline(machine)) waiting = true
  }
  if (waiting) resume()
  else pause()
})
</script>

<template>
  <p v-if="!workspace.machines.length" class="text-sm text-muted">Pair a computer to sync this skill.</p>
  <table v-else class="w-full table-fixed text-sm">
    <thead class="text-xs text-muted">
      <tr>
        <th scope="col" class="text-left font-medium">Computer</th>
        <th v-for="agent in agents" :key="agent.id" scope="col" class="w-20 font-medium sm:w-28">
          <UiTooltip :text="agent.hint">
            <span tabindex="0" class="inline-flex flex-col items-center gap-1 sm:flex-row">
              <UiIcon :name="agent.icon" class="text-base" />{{ agent.name }}
            </span>
          </UiTooltip>
        </th>
        <th class="w-6" scope="col"><span class="sr-only">Sync</span></th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="machine in workspace.machines" :key="machine.id" class="border-b border-default last:border-0">
        <th scope="row" class="py-3 pr-2 text-left font-normal">
          <span class="block break-words font-medium">{{ machine.name }}</span>
          <MachineStatus v-if="supportsSkill(machine)" :machine="machine" :revision="workspace.revision" />
          <p v-else class="text-xs text-warning">Update the CLI and sync to install this skill.</p>
        </th>
        <td v-for="agent in agents" :key="agent.id" class="text-center">
          <label class="inline-grid size-11 place-items-center">
            <UiCheckbox
              :aria-label="`${agent.name} on ${machine.name}`"
              :model-value="enabled(machine, agent.id)"
              :disabled="!supportsSkill(machine) || (changes.has(machine.id) && changes.get(machine.id)?.revision === undefined)"
              @update:model-value="update(machine, agent.id, !!$event)"
            />
          </label>
        </td>
        <td class="text-center" role="status">
          <template v-if="changes.get(machine.id)?.done">
            <UiIcon name="i-lucide-check" class="text-success" /><span class="sr-only">Synced</span>
          </template>
          <template v-else-if="changes.get(machine.id)?.revision !== undefined && !isOnline(machine)">
            <UiIcon name="i-lucide-clock" class="text-muted" /><span class="sr-only">Queued until the computer reconnects</span>
          </template>
          <template v-else-if="changes.has(machine.id)">
            <UiIcon name="i-lucide-loader-circle" class="animate-spin text-muted" /><span class="sr-only">Waiting for sync</span>
          </template>
        </td>
      </tr>
    </tbody>
  </table>
</template>
