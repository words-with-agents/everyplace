<script setup lang="ts" generic="Row extends { items: Item[] }">
import AgentMatrixRow, { type OverrideCell } from "./AgentMatrixRow.vue"
import ComputerScope from "./ComputerScope.vue"
import ComputerDevice from "./ComputerDevice.vue"
import { useMediaQuery } from "@vueuse/core"
import { skillAgents as agents } from "../../../shared/agents"
import type { Item, Machine, WorkspaceDetail } from "../../../shared/workspace"

interface MatrixRowEntry {
  row: Row
  key: string
  name: string
  overrides?: (OverrideCell | undefined)[]
}

const props = defineProps<{ rows: Row[]; workspace: WorkspaceDetail; rowKey: (row: Row) => string; rowName: (row: Row) => string; noun: "skill" | "connection"; rowLabel: string; sort?: "ascending" | "descending" }>()
const emit = defineEmits<{ refresh: [] }>()
const targets = useAgentTargets(() => props.workspace, () => emit("refresh"))
const compact = useMediaQuery("(max-width: 767px)", { ssrWidth: 1280 })
const scope = useComputerScope()
const selectedMachine = computed(() => props.workspace.machines.find(m => m.id === scope.value))
let prevMachine: Machine | undefined
const machine = computed(() => {
  const next = selectedMachine.value
  if (
    next && prevMachine
    && next.id === prevMachine.id
    && next.name === prevMachine.name
    && next.skillsOnly === prevMachine.skillsOnly
    && next.skillTargets === prevMachine.skillTargets
    && next.skillFiles === prevMachine.skillFiles
    && next.connectionTargets === prevMachine.connectionTargets
    && next.exclusions === prevMachine.exclusions
    && next.overrides === prevMachine.overrides
  ) {
    return prevMachine
  }
  prevMachine = next
  return next
})
const activityOnly = defineModel<boolean>("activityOnly")
const activity = computed(() => Boolean(!compact.value || activityOnly.value))
const assignments = computed(() => !compact.value || !activityOnly.value)

const emptyOverrides = new Map<string, Set<string>>()
let prevOverrideSig: { id: string; name: string; overrides: Machine["overrides"] }[] = []
let prevOverridesMap: Map<string, Set<string>> | undefined
const overrides = computed(() => {
  if (machine.value) return emptyOverrides
  const machines = props.workspace.machines
  if (
    prevOverridesMap
    && machines.length === prevOverrideSig.length
    && machines.every((m, i) => m.id === prevOverrideSig[i]!.id && m.name === prevOverrideSig[i]!.name && m.overrides === prevOverrideSig[i]!.overrides)
  ) {
    return prevOverridesMap
  }
  prevOverrideSig = machines.map(m => ({ id: m.id, name: m.name, overrides: m.overrides }))
  const names = new Map<string, Set<string>>()
  for (const m of machines) {
    for (const { itemId, agent } of m.overrides) {
      const key = `${itemId}\0${agent}`
      let set = names.get(key)
      if (!set) names.set(key, set = new Set())
      set.add(m.name)
    }
  }
  prevOverridesMap = names
  return names
})

function sameOverrides(a: (OverrideCell | undefined)[] | undefined, b: (OverrideCell | undefined)[] | undefined) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.count !== b[i]?.count || a[i]?.text !== b[i]?.text) return false
  }
  return true
}

let prevRowsRef: Row[] | undefined
let prevRowKeyRef: ((row: Row) => string) | undefined
let prevRowNameRef: ((row: Row) => string) | undefined
let prevMapRef: Map<string, Set<string>> | undefined
let prevShowOverrides = false
let prevEntries: MatrixRowEntry[] = []
let prevByKey = new Map<string, MatrixRowEntry>()

const matrixRows = computed(() => {
  const rows = props.rows
  const rowKey = props.rowKey
  const rowName = props.rowName
  const map = overrides.value
  const showOverrides = !machine.value && map.size > 0
  if (
    rows === prevRowsRef
    && rowKey === prevRowKeyRef
    && rowName === prevRowNameRef
    && map === prevMapRef
    && showOverrides === prevShowOverrides
  ) {
    return prevEntries
  }
  const sameMapAndShow = map === prevMapRef && showOverrides === prevShowOverrides
  const nextByKey = new Map<string, MatrixRowEntry>()
  let allSame = rows.length === prevEntries.length
  const nextEntries = rows.map((row, index) => {
    const key = rowKey(row)
    const name = rowName(row)
    const prev = prevByKey.get(key)
    let cells: (OverrideCell | undefined)[] | undefined
    if (sameMapAndShow && prev && prev.row === row) {
      cells = prev.overrides
    } else if (showOverrides) {
      let hasOverride = false
      const computedCells = agents.map(agent => {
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
        if (!names?.size) return undefined
        hasOverride = true
        return { count: names.size, text: `Overridden on ${[...names].join(", ")}` }
      })
      cells = hasOverride ? computedCells : undefined
      if (prev && sameOverrides(prev.overrides, cells)) cells = prev.overrides
    }
    const entry = prev && prev.row === row && prev.name === name && prev.overrides === cells
      ? prev
      : { row, key, name, overrides: cells }
    if (allSame && prevEntries[index] !== entry) allSame = false
    nextByKey.set(key, entry)
    return entry
  })
  prevRowsRef = rows
  prevRowKeyRef = rowKey
  prevRowNameRef = rowName
  prevMapRef = map
  prevShowOverrides = showOverrides
  prevByKey = nextByKey
  if (allSame) return prevEntries
  prevEntries = nextEntries
  return nextEntries
})
const waiting = computed(() => Boolean(selectedMachine.value && selectedMachine.value.revision < props.workspace.revision))
</script>

<template>
  <div class="flex flex-wrap items-center justify-between gap-2 pb-1">
    <ComputerScope :workspace="workspace" />
    <div v-if="$slots.lead && compact" class="flex gap-1">
      <UiButton size="sm" label="Agents" :variant="activityOnly ? 'ghost' : 'outline'" @click="activityOnly = false" />
      <UiButton size="sm" label="Activity" :variant="activityOnly ? 'outline' : 'ghost'" @click="activityOnly = true" />
    </div>
    <div v-if="!machine && workspace.machines.length" class="flex flex-wrap gap-1">
      <UiTooltip v-for="m in workspace.machines" :key="m.id" v-memo="[m.id, m.name, m.icon]" v-slot="{ trigger }" :text="m.name">
        <button v-bind="trigger" type="button" class="w-12 rounded-md p-1 hover:bg-elevated" :aria-label="`Configure ${m.name}`" @click="scope = m.id">
          <ComputerDevice :icon="m.icon" class="w-full" />
        </button>
      </UiTooltip>
    </div>
  </div>
  <p v-if="assignments" class="text-xs text-muted">
    {{ machine ? "Changes override the default on this computer only." : "Defaults apply to current and future computers. Individual overrides stay in place." }}
  </p>
  <table class="w-full table-fixed text-left text-sm">
    <thead>
      <tr>
        <th scope="col" :aria-sort="sort" class="pr-3 pb-2 align-bottom text-xs font-medium text-muted">
          <slot name="corner">{{ rowLabel }}</slot>
        </th>
        <slot v-if="activity" name="lead-head" />
        <template v-if="assignments">
          <th v-for="agent in agents" :key="agent.id" scope="col" class="w-19 pb-2 text-center text-xs font-medium text-muted md:w-28">
            <span class="inline-flex flex-col items-center gap-1" :title="agent.hint">
              <UiIcon :name="agent.icon" class="text-base" />{{ agent.name }}
            </span>
          </th>
        </template>
      </tr>
    </thead>
    <tbody v-memo="[matrixRows, machine, noun, activity, assignments, waiting]">
      <AgentMatrixRow
        v-for="entry in matrixRows"
        :key="entry.key"
        :row="entry.row"
        :name="entry.name"
        :noun="noun"
        :machine="machine"
        :activity="activity"
        :assignments="assignments"
        :waiting="waiting"
        :overrides="entry.overrides"
        :targets="targets"
      >
        <template #row-head="{ row }">
          <slot name="row-head" :row="row" />
        </template>
        <template #lead="{ row }">
          <slot name="lead" :row="row" />
        </template>
      </AgentMatrixRow>
    </tbody>
  </table>
</template>
