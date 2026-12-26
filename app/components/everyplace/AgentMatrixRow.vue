<script setup lang="ts" generic="Row extends { items: Item[] }">
import { skillAgents as agents, type SkillAgent } from "../../../shared/agents"
import type { Item, Machine } from "../../../shared/workspace"
import type { AgentTargets } from "../../composables/useAgentTargets"

export interface OverrideCell {
  count: number
  text: string
}

const props = defineProps<{
  row: Row
  name: string
  noun: "skill" | "connection"
  machine?: Machine
  activity: boolean
  assignments: boolean
  waiting: boolean
  overrides?: readonly (OverrideCell | undefined)[]
  targets: AgentTargets
}>()

defineSlots<{
  "row-head"?: (props: { row: Row }) => unknown
  lead?: (props: { row: Row }) => unknown
}>()

const onToggle: Record<SkillAgent, (value: unknown) => void> = {
  codex: value => props.targets.set(props.machine, props.row.items, "codex", !!value),
  claude: value => props.targets.set(props.machine, props.row.items, "claude", !!value),
}

const onReset: Record<SkillAgent, () => void> = {
  codex: () => props.targets.set(props.machine, props.row.items, "codex", null),
  claude: () => props.targets.set(props.machine, props.row.items, "claude", null),
}
</script>

<template>
  <tr class="group border-t border-default hover:bg-muted">
    <th scope="row" class="pr-2 text-left font-normal">
      <slot name="row-head" :row="row" />
    </th>
    <slot v-if="activity" name="lead" :row="row" />
    <template v-if="assignments">
      <td v-for="(agent, agentIndex) in agents" :key="agent.id" class="text-center">
        <span v-if="!row.items.length" class="text-dimmed" aria-hidden="true">—</span>
        <span v-else-if="machine?.skillsOnly && noun === 'connection'" class="text-xs text-muted">Skills only</span>
        <span v-else-if="machine && !targets.supported(machine, row.items)" class="text-xs text-warning">Update CLI</span>
        <span v-else class="relative inline-flex items-center">
          <label class="inline-grid size-11 place-items-center">
            <UiCheckbox
              :aria-label="`${agent.name} on ${machine?.name ?? 'all computers'}: ${name}`"
              :model-value="targets.enabled(machine, row.items, agent.id)"
              :indeterminate="targets.mixed(machine, row.items, agent.id)"
              :disabled="targets.saving(machine, row.items, agent.id)"
              @update:model-value="onToggle[agent.id]"
            />
          </label>
          <UiTooltip v-if="machine && targets.overridden(machine, row.items, agent.id)" v-slot="{ trigger }" text="Use the default again">
            <button v-bind="trigger" type="button" class="absolute left-full -ml-2 grid size-6 place-items-center rounded text-muted hover:bg-elevated"
              :aria-label="`Use default for ${name} in ${agent.name}`" :disabled="targets.saving(machine, row.items, agent.id)"
              @click="onReset[agent.id]">
              <UiIcon name="i-lucide-rotate-ccw" />
            </button>
          </UiTooltip>
          <UiTooltip v-if="overrides?.[agentIndex]" v-slot="{ trigger }" :text="overrides?.[agentIndex]?.text ?? ''">
            <span v-bind="trigger" tabindex="0" class="absolute left-full -ml-2 rounded-full bg-elevated px-1.5 text-xs text-muted">
              {{ overrides?.[agentIndex]?.count }}<span class="sr-only"> computer overrides</span>
            </span>
          </UiTooltip>
          <UiIcon v-if="waiting" name="i-lucide-clock" class="absolute right-full -mr-2 text-muted" aria-label="Waiting for sync" />
        </span>
      </td>
    </template>
  </tr>
</template>
