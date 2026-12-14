<script setup lang="ts" generic="Row extends { items: Item[] }">
import { skillAgents as agents } from "../../../shared/agents"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ rows: Row[]; workspace: WorkspaceDetail; rowKey: (row: Row) => string; rowName: (row: Row) => string; noun: string; rowLabel: string; sort?: "ascending" | "descending" }>()
const emit = defineEmits<{ refresh: [] }>()
const targets = useAgentTargets(() => props.workspace, () => emit("refresh"))
const waiting = (machine: WorkspaceDetail["machines"][number]) => machine.revision < props.workspace.revision
</script>

<template>
  <p v-if="!workspace.machines.length" class="mb-2 text-xs text-muted">Pair a computer to choose which agents use each {{ noun }}.</p>
  <div class="overflow-x-auto">
    <table class="w-full text-left text-[13px]">
      <thead>
        <tr>
          <th scope="col" rowspan="2" class="sticky left-0 z-10 min-w-40 bg-default pr-3 pb-2 align-bottom text-xs font-medium text-muted" :aria-sort="sort">
            <slot name="corner">{{ rowLabel }}</slot>
          </th>
          <slot name="lead-head" />
          <th
            v-for="machine in workspace.machines" :key="machine.id" scope="colgroup" :colspan="agents.length"
            class="border-l border-default px-2 pb-1 text-center text-xs font-medium"
          >
            {{ machine.name }}
          </th>
        </tr>
        <tr v-if="workspace.machines.length">
          <template v-for="machine in workspace.machines" :key="machine.id">
            <th v-for="(agent, index) in agents" :key="agent.id" scope="col" class="min-w-24 px-2 pb-2 text-xs font-medium text-muted" :class="index === 0 && 'border-l border-default'">
              <span class="inline-flex flex-col items-center gap-1">
                <UiIcon :name="agent.icon" class="text-base" />{{ agent.name }}
              </span>
            </th>
          </template>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="rowKey(row)" class="group border-t border-default hover:bg-muted">
          <th scope="row" class="sticky left-0 z-10 bg-default pr-3 text-left font-normal group-hover:bg-muted">
            <slot name="row-head" :row="row" />
          </th>
          <slot name="lead" :row="row" />
          <template v-for="machine in workspace.machines" :key="machine.id">
            <td v-for="(agent, index) in agents" :key="agent.id" class="px-2 text-center" :class="index === 0 && 'border-l border-default'">
              <span v-if="!row.items.length" class="text-dimmed" aria-hidden="true">—</span>
              <span v-else-if="!targets.supported(machine, row.items)" class="text-xs text-warning" :title="`Update the CLI on ${machine.name} to choose agents.`">
                Update CLI<span class="sr-only"> on {{ machine.name }} to choose whether {{ agent.name }} uses {{ rowName(row) }}</span>
              </span>
              <span v-else class="inline-flex items-center">
                <label class="inline-grid size-11 place-items-center">
                  <UiCheckbox
                    :aria-label="`${agent.name} on ${machine.name}: ${rowName(row)}`"
                    :model-value="targets.enabled(machine, row.items, agent.id)"
                    :disabled="targets.saving(machine, row.items, agent.id)"
                    @update:model-value="targets.set(machine, row.items, agent.id, !!$event)"
                  />
                </label>
                <span class="w-4">
                  <template v-if="targets.enabled(machine, row.items, agent.id)">
                    <UiIcon v-if="waiting(machine)" name="i-lucide-clock" class="text-muted" /><UiIcon v-else name="i-lucide-check" class="text-success" />
                    <span class="sr-only">{{ waiting(machine) ? "Waiting for the computer to sync" : "Synced" }}</span>
                  </template>
                </span>
              </span>
            </td>
          </template>
        </tr>
      </tbody>
    </table>
  </div>
</template>
