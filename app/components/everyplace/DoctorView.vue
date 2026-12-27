<script setup lang="ts">
import { defineAsyncComponent, effectScope, type EffectScope, type Ref } from "vue"
import { formatTimeAgo } from "@vueuse/core"
import { bytes, online } from "../../utils/computer"
import MachineStatus from "./MachineStatus.vue"
import { agents } from "../../../shared/agents"
import { agentCells, agentSetup, diagnoseItems, diagnoseMachines, startupCost, type Finding } from "../../../shared/doctor"
import type { Machine, View, WorkspaceDetail } from "../../../shared/workspace"
import ComputerDevice from "./ComputerDevice.vue"
import ComputerScope from "./ComputerScope.vue"
import CopyPrompt from "./CopyPrompt.vue"
import PageHeader from "./PageHeader.vue"

const PairModal = defineAsyncComponent(() => import("./PairModal.vue"))

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const emit = defineEmits<{ go: [view: View] }>()
const toast = useToast()
const { everyplaceBuilt } = useRuntimeConfig().public
const slowNow = useClock(15_000)
const fastClock = shallowRef<{ now: Ref<Date> } | null>(null)
let fastScope: EffectScope | null = null
function stopFastClock() {
  fastScope?.stop()
  fastScope = null
  fastClock.value = null
}
let lastNow = slowNow.value
const now = computed(() => {
  const candidate = fastClock.value?.now.value ?? slowNow.value
  if (candidate.getTime() >= lastNow.getTime()) lastNow = candidate
  return lastNow
})
const pairing = ref(false)
const sending = ref<string | null>(null)
const opened = ref<string[]>([])
const intro = { icon: "i-mingcute-stethoscope-line", text: "Pair a computer to check its disk space, memory and synced files from here." }
const scope = useComputerScope()
const machines = useScopedMachines(() => props.workspace)
const items = computed(() => props.workspace.items)
const itemFindings = computed(() => diagnoseItems(items.value))
const startup = computed(() => startupCost({ items: items.value }))
const empty = computed(() => !props.workspace.machines.length && !itemFindings.value.length && !startup.value.rows.length)
const routes = { teleproxy: "Teleproxy", "local-proxy": "Local proxy", "remote-proxy": "Remote proxy", default: "Default" }
const machineAgents = computed(() => machines.value.map(machine => {
  const setup = agentSetup(machine)
  return {
    machine,
    agents: setup,
    cells: agentCells(machine, props.workspace.revision, items.value, setup),
  }
}))

type DoctorRow = {
  machine: Machine
  online: boolean
  cells: ReturnType<typeof agentCells>
  agents: ReturnType<typeof agentSetup>
  result: NonNullable<Machine["doctor"]>["result"] | undefined
  findings: Finding[]
  act: boolean
}

function sameFindings(a: readonly Finding[], b: readonly Finding[]) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!
    const right = b[i]!
    if (left.level !== right.level || left.icon !== right.icon || left.title !== right.title || left.detail !== right.detail || left.view !== right.view || left.action !== right.action) {
      return false
    }
  }
  return true
}

const rows = computed<DoctorRow[]>((previous) => {
  const at = now.value.getTime()
  const prevById = previous ? new Map(previous.map(row => [row.machine.id, row])) : undefined
  let changed = !previous || previous.length !== machineAgents.value.length
  const next = machineAgents.value.map(({ machine, agents, cells }, index) => {
    const isOnline = online(machine, now.value)
    const findings = diagnoseMachines({ revision: props.workspace.revision, items: items.value, machines: [machine] }, at, everyplaceBuilt)
    const prev = prevById?.get(machine.id)
    if (
      prev
      && prev.machine === machine
      && prev.online === isOnline
      && prev.cells === cells
      && prev.agents === agents
      && prev.result === machine.doctor?.result
      && sameFindings(prev.findings, findings)
    ) {
      if (previous?.[index] !== prev) changed = true
      return prev
    }
    changed = true
    return {
      machine,
      online: isOnline,
      cells,
      agents,
      result: machine.doctor?.result,
      findings,
      act: findings.some(finding => finding.level === "act"),
    }
  })
  return changed ? next : previous!
})
const waiting = (m: Machine) => m.doctor && !m.doctor.result && now.value.getTime() - m.doctor.requestedAt < 90_000
const running = computed(() => machines.value.some(m => waiting(m) && online(m, now.value)))
watch(running, (active) => {
  if (!active) {
    stopFastClock()
    return
  }
  if (fastScope) return
  fastScope = effectScope()
  const fastNow = fastScope.run(() => useClock(5000))
  fastClock.value = fastNow ? { now: fastNow } : null
}, { immediate: true })
onBeforeUnmount(stopFastClock)
const checked = computed(() => Math.max(0, ...machines.value.map(m => m.doctor?.result?.completedAt ?? 0)))

function status(m: Machine) {
  const check = m.doctor
  if (check?.result) return "Checked " + formatTimeAgo(new Date(check.result.completedAt), {}, now.value)
  if (!online(m, now.value)) return check ? "Queued until next sync" : "Offline"
  if (!check) return "Ready"
  return waiting(m) ? "Waiting for next sync…" : "Still waiting for the watcher"
}

function toggle(id: string) {
  opened.value = opened.value.includes(id) ? opened.value.filter(o => o !== id) : [...opened.value, id]
}

async function run(machineId?: string) {
  sending.value = machineId ?? "all"
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/doctor`, { method: "POST", query: { machineId: machineId ?? (scope.value || undefined) } })
    await props.refresh()
  } catch {
    toast.add({ title: "Couldn't start the check", description: "Check your connection and try again.", color: "error" })
  } finally {
    sending.value = null
  }
}
</script>

<template>
  <div class="flex min-w-0 flex-col gap-6">
    <PageHeader title="Doctor" :intro="empty ? intro : undefined">
      <template v-if="workspace.machines.length">
        <ComputerScope :workspace="workspace" />
        <span v-if="checked && !running" class="text-xs text-muted">Checked {{ formatTimeAgo(new Date(checked), {}, now) }}</span>
        <CopyPrompt action="doctor" :workspace="workspace" icon-only />
        <UiButton icon="i-mingcute-stethoscope-line" :label="running ? 'Checking…' : 'Run checks'" :loading="sending === 'all' || running" @click="run()" />
      </template>
      <template v-else>
        <UiButton icon="i-lucide-plus" label="Pair computer" @click="pairing = true" />
        <CopyPrompt action="pair" :workspace="workspace" />
      </template>
    </PageHeader>

    <table v-if="rows.length" class="w-full table-fixed divide-y divide-default text-left text-sm">
      <caption class="sr-only">Agents by computer</caption>
      <colgroup>
        <col class="sm:w-56">
        <col v-for="agent in agents" :key="agent.id" class="w-8 sm:w-auto">
        <col class="w-16 sm:w-24">
      </colgroup>
      <thead>
        <tr class="text-xs text-muted">
          <th scope="col" class="py-2 font-normal"><span class="sr-only">Computer</span></th>
          <th v-for="agent in agents" :key="agent.id" scope="col" class="px-2 py-2 font-normal">
            <span class="inline-flex min-w-0 items-center gap-2">
              <UiIcon :name="agent.icon" class="shrink-0" />
              <span class="truncate max-sm:sr-only">{{ agent.name }}</span>
            </span>
          </th>
          <th scope="col" class="py-2"><span class="sr-only">Action</span></th>
        </tr>
      </thead>
      <tbody v-for="row in rows" :key="row.machine.id">
        <tr>
          <th scope="row" class="font-normal">
            <button
              type="button" class="flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg py-2.5 text-left hover:bg-muted focus-visible:bg-muted"
              :aria-expanded="opened.includes(row.machine.id)" :aria-controls="`doctor-${row.machine.id}`" @click="toggle(row.machine.id)"
            >
              <UiIcon name="i-lucide-chevron-right" class="shrink-0 text-muted transition-transform" :class="opened.includes(row.machine.id) && 'rotate-90'" />
              <span class="relative w-9 shrink-0 max-sm:hidden">
                <ComputerDevice :icon="row.machine.icon" class="w-full" />
                <span class="everyplace-dot absolute -right-0.5 -bottom-0.5 bg-default ring-2 ring-[var(--ui-bg)]" :data-state="row.online ? 'online' : 'offline'" aria-hidden="true" />
              </span>
              <span class="min-w-0">
                <span class="block truncate font-medium">{{ row.machine.name }}</span>
                <span v-if="!row.online || waiting(row.machine)" class="block truncate text-xs text-muted">{{ row.online ? "Waiting for next sync…" : `Seen ${formatTimeAgo(new Date(row.machine.lastSeen), {}, now)}` }}</span>
              </span>
            </button>
          </th>
          <td v-for="cell in row.cells" :key="cell.id" class="px-2">
            <UiTooltip v-slot="{ trigger }" :text="cell.label">
              <span v-bind="trigger" role="img" :aria-label="cell.label" class="flex min-w-0 items-center gap-2">
                <span class="doctor-mark" :data-state="cell.state" />
                <span v-if="cell.word" class="truncate text-warning max-sm:hidden">{{ cell.word }}</span>
              </span>
            </UiTooltip>
          </td>
          <td class="text-right">
            <UiButton v-if="row.findings.length" size="sm" variant="ghost" class="max-sm:px-1.5" :aria-label="`Review ${row.machine.name}${row.act ? ', needs action' : ''}`" :aria-expanded="opened.includes(row.machine.id)" @click="toggle(row.machine.id)">
              <UiIcon v-if="row.act" name="i-lucide-triangle-alert" class="text-warning" />
              Review
            </UiButton>
            <UiTooltip v-else v-slot="{ trigger }" :text="`Check ${row.machine.name} again`">
              <UiButton v-bind="trigger" size="sm" variant="ghost" icon="i-lucide-refresh-cw" :aria-label="`Check ${row.machine.name} again`" :loading="sending === row.machine.id || (row.online && !!waiting(row.machine))" @click="run(row.machine.id)" />
            </UiTooltip>
          </td>
        </tr>
        <tr v-if="opened.includes(row.machine.id)" :id="`doctor-${row.machine.id}`">
          <td :colspan="agents.length + 2" class="space-y-3 pb-4 pl-6.5">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
              <MachineStatus :machine="row.machine" :revision="workspace.revision" />
              <span role="status">{{ status(row.machine) }}</span>
              <span v-if="row.machine.revision >= 0">Revision {{ row.machine.revision }}</span>
              <span v-if="row.result?.changed != null">{{ row.result.changed ? `${row.result.changed} changed` : "Files match" }}</span>
              <span>{{ bytes(row.machine.diskFree) }} disk free</span>
              <span>{{ bytes(row.machine.memoryFree) }} memory free</span>
              <button v-if="row.result?.files && row.result.files.settings !== 'off'" type="button" class="cursor-pointer underline underline-offset-4" @click="emit('go', 'scripts')">
                Agent settings {{ row.result.files.settings === "conflict" ? "need review" : row.result.files.settings }}
              </button>
              <span v-if="row.result?.files?.skills?.required">Local skill backups · {{ row.result.files.skills.protected }} of {{ row.result.files.skills.required }}</span>
              <span v-if="row.result?.disk">
                <template v-if="row.result.disk.atLeast">At least {{ bytes(row.result.disk.atLeast) }} reclaimable</template>
                <template v-else-if="row.result.disk.atMost">Up to {{ bytes(row.result.disk.atMost) }} reclaimable</template>
                <template v-else-if="row.result.disk.atMost === 0">No reclaimable space found</template>
                <template v-else>No confirmed savings</template>
                · whatfrees{{ row.result.disk.complete ? "" : " (partial scan)" }}
                <template v-if="row.result.disk.mirrors"> · {{ row.result.disk.mirrors }} Fleetjobs {{ row.result.disk.mirrors === 1 ? "copy" : "copies" }} found</template>
              </span>
            </div>
            <ul v-if="row.findings.length">
              <li v-for="(finding, index) in row.findings" :key="index">
                <button type="button" class="everyplace-row gap-3 py-2" @click="emit('go', finding.view)">
                  <UiIcon :name="finding.icon" class="shrink-0" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
                  <span class="min-w-0 flex-1 wrap-anywhere">
                    <span class="block">{{ finding.title }}</span>
                    <span class="block text-xs text-muted">{{ finding.detail }}</span>
                  </span>
                  <span class="sr-only">{{ finding.action }}</span>
                  <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
                </button>
              </li>
            </ul>
            <p v-if="!row.machine.setup" class="text-muted">Skill counts and routes unavailable. Update the CLI and restart sync.</p>
            <div v-if="row.agents.length" class="divide-y divide-default">
              <div v-for="agent in row.agents" :key="agent.id" class="grid grid-cols-2 gap-x-3 gap-y-1 py-2 sm:grid-cols-[1fr_1.2fr_1.2fr_1.3fr]">
                <div class="font-medium">
                  {{ agent.name }}
                  <div v-if="agent.route" class="font-normal text-muted">{{ routes[agent.route] }}</div>
                </div>
                <div v-if="agent.skills" class="tabular-nums">
                  {{ agent.skills.everyplace }} synced {{ agent.skills.everyplace === 1 ? "skill" : "skills" }}
                  <div v-if="agent.skills.elsewhere" class="text-muted">{{ agent.skills.elsewhere }} local</div>
                </div>
                <span v-else class="text-dimmed">–</span>
                <div>
                  <template v-if="agent.mcp?.configured">
                    {{ agent.mcp.configured }} MCP {{ agent.mcp.configured === 1 ? 'entry' : 'entries' }}
                    <div v-if="agent.mcp.executor" class="text-muted">{{ agent.mcp.executor }} via Executor</div>
                  </template>
                  <span v-else class="text-dimmed">{{ agent.mcp === null ? 'MCP unreadable' : agent.mcp || agent.id === 'gemini' ? '–' : 'MCP unchecked' }}</span>
                </div>
                <div>
                  <span v-if="agent.instructions">Instructions · {{ agent.instructions }}</span>
                  <div v-if="agent.memoryFiles" class="text-muted">{{ agent.memoryFiles }} memory {{ agent.memoryFiles === 1 ? 'file' : 'files' }}</div>
                </div>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-x-5 gap-y-2">
              <UiButton v-if="row.findings.length" size="sm" variant="outline" icon="i-lucide-refresh-cw" label="Check again" :loading="sending === row.machine.id || (row.online && !!waiting(row.machine))" @click="run(row.machine.id)" />
              <UiTooltip v-for="view in (['skills', 'connections', 'instructions'] as const)" :key="view" v-slot="{ trigger }" :text="view === 'connections' ? 'Routes and MCP entries show settings. Doctor doesn’t test connections.' : `Open ${view}`">
                <button v-bind="trigger" type="button" class="cursor-pointer underline underline-offset-4" @click="emit('go', view)">Review {{ view }}</button>
              </UiTooltip>
            </div>
          </td>
        </tr>
      </tbody>
    </table>

    <ul v-if="itemFindings.length">
      <li v-for="(finding, index) in itemFindings" :key="index">
        <button type="button" class="everyplace-row gap-3 py-2.5" @click="emit('go', finding.view)">
          <UiIcon :name="finding.icon" class="shrink-0" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
          <span class="min-w-0 flex-1 sm:truncate">
            {{ finding.title }}<span class="text-muted max-sm:block"><span class="max-sm:hidden"> · </span>{{ finding.detail }}</span>
          </span>
          <span class="sr-only">{{ finding.action }}</span>
          <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
        </button>
      </li>
    </ul>

    <details v-if="startup.rows.length" class="text-sm">
      <summary class="cursor-pointer text-muted">Startup context · about {{ startup.total.toLocaleString("en") }} tokens from skill descriptions and instructions</summary>
      <div class="mt-4 flex flex-col gap-2.5">
        <div v-for="row in startup.rows" :key="row.kind + row.name" class="grid grid-cols-[minmax(0,10rem)_1fr_4rem] items-center gap-3">
          <span class="truncate" :class="row.kind === 'skill' && 'font-mono text-sm'">{{ row.name }}</span>
          <span class="h-2 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
            <span class="block h-full rounded-full bg-quiet" :style="{ width: `${Math.max(2, (row.tokens / startup.max) * 100)}%` }" />
          </span>
          <span class="text-right text-xs text-muted tabular-nums">{{ row.tokens.toLocaleString("en") }}</span>
        </div>
        <p v-if="startup.more" class="text-xs text-dimmed">and {{ startup.more }} more</p>
      </div>
    </details>
    <PairModal v-if="pairing" v-model:open="pairing" :workspace="workspace" @refresh="refresh()" />
  </div>
</template>

<style scoped>
.doctor-mark {
  flex: none;
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 999px;
  background: var(--ink);
}
/* Half filled: phones hide the revision beside it, and color alone can't set it apart from the full dot. */
.doctor-mark[data-state="behind"] { background: linear-gradient(90deg, var(--accent-ink) 50%, transparent 50%); box-shadow: inset 0 0 0 1.5px var(--accent-ink); }
.doctor-mark[data-state="attention"] { background: var(--accent-ink); border-radius: 1px; transform: rotate(45deg); }
.doctor-mark[data-state="none"] { height: 1.5px; border-radius: 0; background: var(--quiet); opacity: 0.6; }
.doctor-mark[data-state="unknown"] { background: none; border: 1.5px dotted var(--quiet); }
</style>
