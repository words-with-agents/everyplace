<script setup lang="ts" generic="Row extends { items: Item[] }">
import ComputerScope from "./ComputerScope.vue"
import ComputerDevice from "./ComputerDevice.vue"
import { useMediaQuery } from "@vueuse/core"
import { skillAgents as agents } from "../../../shared/agents"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ rows: Row[]; workspace: WorkspaceDetail; rowKey: (row: Row) => string; rowName: (row: Row) => string; noun: "skill" | "connection"; rowLabel: string; sort?: "ascending" | "descending" }>()
const emit = defineEmits<{ refresh: [] }>()
const targets = useAgentTargets(() => props.workspace, () => emit("refresh"))
const compact = useMediaQuery("(max-width: 767px)", { ssrWidth: 1280 })
const scope = useComputerScope()
const machine = computed(() => props.workspace.machines.find(m => m.id === scope.value))
const activityOnly = defineModel<boolean>("activityOnly")
const activity = computed(() => !compact.value || activityOnly.value)
const assignments = computed(() => !compact.value || !activityOnly.value)
const overrides = computed(() => {
  const names = new Map<string, Set<string>>()
  if (machine.value) return names
  for (const m of props.workspace.machines) {
    for (const { itemId, agent } of m.overrides) {
      const key = `${itemId}\0${agent}`
      let set = names.get(key)
      if (!set) names.set(key, set = new Set())
      set.add(m.name)
    }
  }
  return names
})
const matrixRows = computed(() => {
  const map = overrides.value
  const showOverrides = !machine.value && map.size > 0
  return props.rows.map(row => {
    const key = props.rowKey(row)
    const name = props.rowName(row)
    const cells = showOverrides
      ? agents.map(agent => {
          let names: Set<string> | undefined
          for (const item of row.items) {
            const set = map.get(`${item.id}\0${agent.id}`)
            if (!set) continue
            if (row.items.length === 1) {
              names = set
              break
            }
            names ??= new Set()
            for (const value of set) names.add(value)
          }
          return names?.size ? { count: names.size, text: `Overridden on ${[...names].join(", ")}` } : undefined
        })
      : undefined
    return { row, key, name, overrides: cells }
  })
})
// Rows are grids, not table rows, so the browser can skip the layout and style of the ones off screen. The roles keep the table for screen readers.
const rowGrid = "grid grid-rows-[auto] grid-cols-[minmax(0,1fr)] grid-flow-col auto-cols-(--col)"
const waiting = computed(() => machine.value && machine.value.revision < props.workspace.revision)
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-2 pb-1">
    <ComputerScope :workspace="workspace" />
    <div v-if="$slots.lead && compact" class="flex gap-1">
      <UiButton size="sm" label="Agents" :variant="activityOnly ? 'ghost' : 'outline'" @click="activityOnly = false" />
      <UiButton size="sm" label="Activity" :variant="activityOnly ? 'outline' : 'ghost'" @click="activityOnly = true" />
    </div>
    <div v-if="!machine && workspace.machines.length" class="flex flex-wrap gap-1">
      <UiTooltip v-for="m in workspace.machines" :key="m.id" v-slot="{ trigger }" :text="m.name">
        <button v-bind="trigger" type="button" class="w-12 rounded-md p-1 hover:bg-elevated" :aria-label="`Configure ${m.name}`" @click="scope = m.id">
          <ComputerDevice :icon="m.icon" class="w-full" />
        </button>
      </UiTooltip>
    </div>
  </div>
  <p v-if="assignments" class="text-xs text-muted">
    {{ machine ? "Changes override the default on this computer only." : "Defaults apply to current and future computers. Individual overrides stay in place." }}
  </p>
  <table role="table" class="block w-full text-left text-sm md:[--col:7rem]" :class="activity && !assignments ? '[--col:5rem]' : '[--col:4.75rem]'">
    <thead role="rowgroup" class="block">
      <tr role="row" :class="rowGrid" class="items-end">
        <th scope="col" role="columnheader" :aria-sort="sort" class="pr-3 pb-2 align-bottom text-xs font-medium text-muted">
          <slot name="corner">{{ rowLabel }}</slot>
        </th>
        <slot v-if="activity" name="lead-head" />
        <template v-if="assignments">
          <th v-for="agent in agents" :key="agent.id" scope="col" role="columnheader" class="w-19 pb-2 text-center text-xs font-medium text-muted md:w-28">
            <span class="inline-flex flex-col items-center gap-1" :title="agent.hint">
              <UiIcon :name="agent.icon" class="text-base" />{{ agent.name }}
            </span>
          </th>
        </template>
      </tr>
    </thead>
    <tbody role="rowgroup" class="block">
      <tr v-for="entry in matrixRows" :key="entry.key" role="row" :class="rowGrid" class="group items-center border-t border-default [contain-intrinsic-size:auto_3.3rem] [content-visibility:auto] hover:bg-muted">
        <th scope="row" role="rowheader" class="pr-2 text-left font-normal">
          <slot name="row-head" :row="entry.row" />
        </th>
        <slot v-if="activity" name="lead" :row="entry.row" />
        <template v-if="assignments">
          <td v-for="(agent, agentIndex) in agents" :key="agent.id" role="cell" class="text-center">
            <span v-if="!entry.row.items.length" class="text-dimmed" aria-hidden="true">—</span>
            <span v-else-if="machine?.skillsOnly && noun === 'connection'" class="text-xs text-muted">Skills only</span>
            <span v-else-if="machine && !targets.supported(machine, entry.row.items)" class="text-xs text-warning">Update CLI</span>
            <span v-else class="relative inline-flex items-center">
              <label class="inline-grid size-11 place-items-center">
                <UiCheckbox
                  :aria-label="`${agent.name} on ${machine?.name ?? 'all computers'}: ${entry.name}`"
                  :model-value="targets.enabled(machine, entry.row.items, agent.id)"
                  :indeterminate="targets.mixed(machine, entry.row.items, agent.id)"
                  :disabled="targets.saving(machine, entry.row.items, agent.id)"
                  @update:model-value="targets.set(machine, entry.row.items, agent.id, !!$event)"
                />
              </label>
              <UiTooltip v-if="machine && targets.overridden(machine, entry.row.items, agent.id)" v-slot="{ trigger }" text="Use the default again">
                <button v-bind="trigger" type="button" class="absolute left-full -ml-2 grid size-6 place-items-center rounded text-muted hover:bg-elevated"
                  :aria-label="`Use default for ${entry.name} in ${agent.name}`" :disabled="targets.saving(machine, entry.row.items, agent.id)"
                  @click="targets.set(machine, entry.row.items, agent.id, null)">
                  <UiIcon name="i-lucide-rotate-ccw" />
                </button>
              </UiTooltip>
              <UiTooltip v-if="entry.overrides?.[agentIndex]" v-slot="{ trigger }" :text="entry.overrides?.[agentIndex]?.text ?? ''">
                <span v-bind="trigger" tabindex="0" class="absolute left-full -ml-2 rounded-full bg-elevated px-1.5 text-xs text-muted">
                  {{ entry.overrides?.[agentIndex]?.count }}<span class="sr-only"> computer overrides</span>
                </span>
              </UiTooltip>
              <UiIcon v-if="waiting" name="i-lucide-clock" class="absolute right-full -mr-2 text-muted" aria-label="Waiting for sync" />
            </span>
          </td>
        </template>
      </tr>
    </tbody>
  </table>
</template>
