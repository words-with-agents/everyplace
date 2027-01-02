<script setup lang="ts">
import { shortDay, windowDays, type PluginUsageSummary } from "../../../shared/usage-view"
import { skillAgents } from "../../../shared/agents"
import type { Item, WorkspaceDetail } from "../../../shared/workspace"
import ComputerDevice from "./ComputerDevice.vue"
import MachineStatus from "./MachineStatus.vue"

const props = defineProps<{ items: Item[]; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const targets = useAgentTargets(() => props.workspace, () => emit("refresh"))
const computers = computed(() => [undefined, ...props.workspace.machines])
const { data: session } = useEveryplaceSession()
const allowed = session.value?.user?.views.includes("usage") === true
// Parents pass a new array on every render. A new query object would fetch the same usage again.
const usageQuery = computed<{ summary: "plugin"; days: "30"; kind: "skill" | "mcp"; name: string[] }>((previous) => {
  const kind = props.items[0]?.kind === "skill" ? "skill" : "mcp"
  const name = [...new Set(props.items.map(item => item.name))]
  if (previous?.kind === kind && previous.name.length === name.length && name.every((value, i) => value === previous.name[i])) return previous
  return { summary: "plugin", days: "30", kind, name }
})
const { data, error, status } = useLazyFetch<PluginUsageSummary>(() => `/api/workspaces/${props.workspace.id}/usage`, {
  query: usageQuery, server: false, deep: false, immediate: allowed && props.items.length > 0, watch: allowed ? undefined : false,
})
const usage = computed(() => {
  const byDay = new Map((data.value?.days ?? []).map(row => [row.day, row]))
  const days = windowDays(30, Date.now()).map(day => {
    const hit = byDay.get(day)
    return { day, calls: hit?.calls ?? 0, errors: hit?.errors ?? 0 }
  })
  let calls = 0
  let errors = 0
  let peak = 1
  let last: string | undefined
  for (const day of days) {
    calls += day.calls
    errors += day.errors
    if (day.calls > peak) peak = day.calls
    if (day.calls) last = day.day
  }
  return { days, peak, calls, errors, last }
})
</script>

<template>
  <section class="py-4">
    <h2 class="mb-3 text-lg font-semibold tracking-tight">Where it runs</h2>
    <div class="overflow-x-auto">
      <table class="w-full text-center text-sm">
        <thead class="text-xs text-muted">
          <tr>
            <th class="text-left font-normal">Computer</th>
            <th v-for="agent in skillAgents" :key="agent.id" class="w-28 font-normal"><UiIcon :name="agent.icon" /> {{ agent.name }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="machine in computers" :key="machine?.id ?? 'default'" class="border-b border-default">
            <th class="flex flex-wrap items-center gap-2 py-3 text-left font-medium wrap-anywhere">
              <ComputerDevice v-if="machine" :icon="machine.icon" class="w-9 shrink-0" />
              {{ machine?.name ?? 'Default' }}
              <MachineStatus v-if="machine" :machine="machine" :revision="workspace.revision" />
            </th>
            <td v-for="agent in skillAgents" :key="agent.id">
              <span v-if="machine?.skillsOnly && items[0]?.kind === 'connection'" class="text-xs text-muted">Skills only</span>
              <span v-else-if="machine && !targets.supported(machine, items)" class="text-xs text-warning">Update CLI</span>
              <div v-else class="flex items-center justify-center">
                <label class="inline-grid size-11 place-items-center">
                  <UiCheckbox :aria-label="agent.name + ' · ' + (machine?.name ?? 'Default')" :model-value="targets.enabled(machine, items, agent.id)"
                    :indeterminate="targets.mixed(machine, items, agent.id)" :disabled="targets.saving(machine, items, agent.id)"
                    @update:model-value="targets.set(machine, items, agent.id, !!$event)" />
                </label>
                <UiButton v-if="machine && targets.overridden(machine, items, agent.id)" size="sm" variant="ghost" icon="i-lucide-undo-2"
                  :aria-label="'Use default for ' + agent.name + ' on ' + machine.name" :disabled="targets.saving(machine, items, agent.id)"
                  @click="targets.set(machine, items, agent.id, null)" />
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="mt-2 text-xs text-muted">The default applies to new computers and computers without an override.</p>
  </section>
  <section v-if="allowed" class="py-4">
    <h2 class="mb-3 text-lg font-semibold tracking-tight">Usage</h2>
    <p v-if="error" class="text-sm text-muted">Usage unavailable.</p>
    <p v-else-if="status === 'idle' || status === 'pending'" class="text-sm text-muted">Loading usage…</p>
    <p v-else-if="!usage.calls" class="text-sm text-muted">No calls reported for this plugin in the last 30 days.</p>
    <template v-else>
      <dl class="grid grid-cols-3 gap-3 text-sm tabular-nums">
        <div><dt class="text-muted">Calls, 30 days</dt><dd class="text-lg font-semibold">{{ usage.calls }}</dd></div>
        <div><dt class="text-muted">Errors</dt><dd class="text-lg font-semibold">{{ usage.errors }}</dd></div>
        <div><dt class="text-muted">Last used</dt><dd class="text-lg font-semibold">{{ usage.last && shortDay(usage.last) }}</dd></div>
      </dl>
      <div class="mt-4 flex h-20 items-end gap-1">
        <span v-for="day in usage.days" :key="day.day" class="min-h-px flex-1 rounded-xs bg-inverted/70"
          :style="{ height: day.calls / usage.peak * 100 + '%' }" :title="shortDay(day.day) + ' · ' + day.calls + ' calls · ' + day.errors + ' errors'" />
      </div>
      <div class="mt-1 flex justify-between text-xs text-muted"><span>30 days ago</span><span>Today</span></div>
    </template>
  </section>
</template>
