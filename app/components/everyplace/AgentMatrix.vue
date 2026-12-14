<script setup lang="ts" generic="Row extends { items: Item[] }">
import { useMediaQuery } from "@vueuse/core"
import { skillAgents as agents } from "../../../shared/agents"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ rows: Row[]; workspace: WorkspaceDetail; rowKey: (row: Row) => string; rowName: (row: Row) => string; noun: "skill" | "connection"; rowLabel: string; sort?: "ascending" | "descending" }>()
const emit = defineEmits<{ refresh: [] }>()
const targets = useAgentTargets(() => props.workspace, () => emit("refresh"))
const compact = useMediaQuery("(max-width: 767px)", { ssrWidth: 1280 })
const selection = defineModel<string>("machineId")
const machines = computed(() => {
  const all = props.workspace.machines
  if (!compact.value) return all
  const selected = all.find(machine => machine.id === selection.value)
  if (selected) return [selected]
  return props.noun === "skill" ? [] : all.slice(0, 1)
})
const activity = computed(() => !compact.value || !machines.value.length)
const waiting = (machine: WorkspaceDetail["machines"][number]) => machine.revision < props.workspace.revision
</script>

<template>
  <p v-if="!workspace.machines.length" class="mb-2 text-xs text-muted">Pair a computer to choose which agents use each {{ noun }}.</p>
  <label v-else-if="compact && (noun === 'skill' || workspace.machines.length > 1)" class="mb-4 flex items-center gap-3 text-sm font-medium">
    Show
    <select :value="machines[0]?.id ?? ''" data-slot="select-trigger" @change="selection = ($event.target as HTMLSelectElement).value">
      <option v-if="noun === 'skill'" value="">Skill activity</option>
      <option v-for="machine in workspace.machines" :key="machine.id" :value="machine.id">{{ machine.name }} · Agents</option>
    </select>
  </label>
  <div class="overflow-x-auto [contain:inline-size]">
    <table class="w-full text-left text-sm max-md:table-fixed">
      <thead>
        <tr>
          <th
            scope="col" rowspan="2" :aria-sort="sort"
            class="sticky left-0 z-10 bg-default pr-3 pb-2 align-bottom text-xs font-medium text-muted md:min-w-40"
            :class="noun === 'connection' && 'md:w-68'"
          >
            <slot name="corner">{{ rowLabel }}</slot>
          </th>
          <slot v-if="activity" name="lead-head" />
          <th
            v-for="machine in machines" :key="machine.id" scope="colgroup" :colspan="agents.length"
            class="border-l border-default px-2 pb-1 text-center text-xs font-medium wrap-anywhere max-md:w-44"
          >
            {{ machine.name }}
          </th>
        </tr>
        <tr v-if="machines.length">
          <template v-for="machine in machines" :key="machine.id">
            <th v-for="(agent, index) in agents" :key="agent.id" scope="col" class="px-1 pb-2 text-center text-xs font-medium text-muted md:w-24 md:min-w-16" :class="index === 0 && 'border-l border-default'">
              <span class="inline-flex flex-col items-center gap-1">
                <UiIcon :name="agent.icon" class="text-base" />{{ agent.name }}
              </span>
            </th>
          </template>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="rowKey(row)" class="group border-t border-default hover:bg-muted">
          <th scope="row" class="sticky left-0 z-10 bg-default pr-3 text-left font-normal group-hover:bg-muted md:max-w-0">
            <slot name="row-head" :row="row" />
          </th>
          <slot v-if="activity" name="lead" :row="row" />
          <template v-for="machine in machines" :key="machine.id">
            <td v-for="(agent, index) in agents" :key="agent.id" class="px-2 text-center" :class="index === 0 && 'border-l border-default'">
              <span v-if="!row.items.length" class="text-dimmed" aria-hidden="true">—</span>
              <span v-else-if="machine.skillsOnly && noun === 'connection'" class="text-xs text-muted">Skills only</span>
              <span v-else-if="!targets.supported(machine, row.items)" class="text-xs text-warning" :title="`Update the CLI on ${machine.name} to choose agents.`">
                Update CLI<span class="sr-only"> on {{ machine.name }} to choose whether {{ agent.name }} uses {{ rowName(row) }}</span>
              </span>
              <span v-else class="relative inline-flex items-center">
                <label class="inline-grid size-11 place-items-center">
                  <UiCheckbox
                    :aria-label="`${agent.name} on ${machine.name}: ${rowName(row)}`"
                    :model-value="targets.enabled(machine, row.items, agent.id)"
                    :disabled="targets.saving(machine, row.items, agent.id)"
                    @update:model-value="targets.set(machine, row.items, agent.id, !!$event)"
                  />
                </label>
                <template v-if="targets.enabled(machine, row.items, agent.id)">
                  <UiIcon v-if="waiting(machine)" name="i-lucide-clock" class="absolute left-full -ml-2 text-muted" />
                  <span class="sr-only">{{ waiting(machine) ? "Waiting for the computer to sync" : "Synced" }}</span>
                </template>
              </span>
            </td>
          </template>
        </tr>
      </tbody>
    </table>
  </div>
</template>
