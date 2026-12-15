<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import { bytes } from "../../utils/computer"
import MachineStatus from "./MachineStatus.vue"
import { agentSetup, diagnoseItems, diagnoseMachines, mergeFindings, startupCost } from "../../../shared/doctor"
import type { Machine, View, WorkspaceDetail } from "../Workspace.vue"
import ComputerScope from "./ComputerScope.vue"
import CopyPrompt from "./CopyPrompt.vue"
import PageHeader from "./PageHeader.vue"
import PairModal from "./PairModal.vue"

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const emit = defineEmits<{ go: [view: View] }>()
const toast = useToast()
const now = useClock(5000)
const pairing = ref(false)
const sending = ref(false)
const intro = { icon: "i-mingcute-stethoscope-line", text: "Pair a computer to check its disk space, memory and synced files from here." }
const scope = useComputerScope()
const machines = useScopedMachines(() => props.workspace)
const items = computed(() => props.workspace.items)
const itemFindings = computed(() => diagnoseItems(items.value))
const machineFindings = computed(() => diagnoseMachines({ revision: props.workspace.revision, items: items.value, machines: machines.value }, now.value.getTime()))
const findings = computed(() => mergeFindings(machineFindings.value, itemFindings.value))
const startup = computed(() => startupCost({ items: items.value }))
const empty = computed(() => !props.workspace.machines.length && !findings.value.length && !startup.value.rows.length)
const routes = { teleproxy: "Teleproxy", "local-proxy": "Local proxy", "remote-proxy": "Remote proxy", default: "Default" }
const computers = computed(() => machines.value.map(machine => ({ machine, agents: agentSetup(machine), result: machine.doctor?.result })))
const waiting = (m: Machine) => m.doctor && !m.doctor.result && now.value.getTime() - m.doctor.requestedAt < 90_000
const running = computed(() => machines.value.some(m => waiting(m) && now.value.getTime() - m.lastSeen < 120_000))

function status(m: Machine) {
  const check = m.doctor
  if (check?.result) return "Checked " + formatTimeAgo(new Date(check.result.completedAt), {}, now.value)
  if (now.value.getTime() - m.lastSeen >= 120_000) return check ? "Queued until next sync" : "Offline"
  if (!check) return "Ready"
  return waiting(m) ? "Waiting for next sync…" : "Still waiting for the watcher"
}

async function run() {
  sending.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/doctor`, { method: "POST", query: { machineId: scope.value || undefined } })
    await props.refresh()
  } catch {
    toast.add({ title: "Couldn't start the check", description: "Check your connection and try again.", color: "error" })
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <div class="flex min-w-0 flex-col gap-6">
    <PageHeader title="Doctor" :intro="empty ? intro : undefined">
      <template v-if="workspace.machines.length">
        <ComputerScope :workspace="workspace" />
        <CopyPrompt action="doctor" :workspace="workspace" />
        <UiButton icon="i-mingcute-stethoscope-line" :label="running ? 'Checking…' : 'Run checks'" :loading="sending || running" @click="run" />
      </template>
      <template v-else>
        <UiButton icon="i-lucide-plus" label="Pair computer" @click="pairing = true" />
        <CopyPrompt action="pair" :workspace="workspace" />
      </template>
    </PageHeader>

    <ul v-if="findings.length">
      <li v-for="(finding, index) in findings" :key="index">
        <button type="button" class="everyplace-row gap-3 py-3" @click="emit('go', finding.view)">
          <UiIcon :name="finding.icon" :class="finding.level === 'act' ? 'text-warning' : 'text-muted'" />
          <span class="min-w-0 flex-1 wrap-anywhere">
            <span class="block font-medium">{{ finding.title }}</span>
            <span class="mt-0.5 block text-sm text-muted">{{ finding.detail }}</span>
          </span>
          <span class="sr-only">{{ finding.action }}</span>
          <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
        </button>
      </li>
    </ul>

    <section v-if="workspace.machines.length" class="divide-y divide-default border-y border-default text-sm">
      <details v-for="{ machine, agents, result } in computers" :key="machine.id" class="group">
        <summary class="grid cursor-pointer list-none grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 py-4 sm:grid-cols-[auto_minmax(0,1fr)_auto] [&::-webkit-details-marker]:hidden">
          <UiIcon name="i-lucide-chevron-right" class="shrink-0 text-muted group-open:rotate-90" />
          <span class="min-w-0 flex-1">
            <span class="block wrap-anywhere font-medium">{{ machine.name }}</span>
            <span role="status" class="block text-xs text-muted">{{ status(machine) }}</span>
          </span>
          <MachineStatus class="col-start-2 sm:col-start-3" :machine="machine" :revision="workspace.revision" />
        </summary>
        <div class="space-y-3 pb-4">
          <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
            <span v-if="result?.changed != null">{{ result.changed ? `${result.changed} changed` : "Files match" }}</span>
            <span>{{ bytes(machine.diskFree) }} disk free</span>
            <span>{{ bytes(machine.memoryFree) }} memory free</span>
            <button v-if="result?.files && result.files.settings !== 'off'" type="button" class="cursor-pointer underline underline-offset-4" @click="emit('go', 'scripts')">
              Agent settings {{ result.files.settings === "conflict" ? "need review" : result.files.settings }}
            </button>
            <span v-if="result?.files?.skills?.required">Local skill backups · {{ result.files.skills.protected }} of {{ result.files.skills.required }}</span>
          </div>
          <p v-if="result?.disk" class="text-xs text-muted">
            <template v-if="result.disk.atLeast">At least {{ bytes(result.disk.atLeast) }} reclaimable</template>
            <template v-else-if="result.disk.atMost">Up to {{ bytes(result.disk.atMost) }} reclaimable</template>
            <template v-else-if="result.disk.atMost === 0">No reclaimable space found</template>
            <template v-else>No confirmed savings</template>
            · whatfrees{{ result.disk.complete ? "" : " (partial scan)" }}
            <span v-if="result.disk.mirrors"> · {{ result.disk.mirrors }} Fleetjobs {{ result.disk.mirrors === 1 ? "copy" : "copies" }} found</span>
          </p>
          <p v-if="!machine.setup" class="text-sm text-muted">Skill counts and routes unavailable. Update the CLI and restart sync.</p>
          <div v-if="agents.length" class="divide-y divide-default border-y border-default">
            <div v-for="row in agents" :key="row.id" class="grid grid-cols-2 gap-x-3 gap-y-1 py-2.5 text-sm sm:grid-cols-[1fr_1.2fr_1.2fr_1.3fr]">
              <div class="font-medium">
                {{ row.name }}
                <div v-if="row.route" class="font-normal text-muted">{{ routes[row.route] }}</div>
              </div>
              <div v-if="row.skills" class="tabular-nums">
                {{ row.skills.everyplace }} synced {{ row.skills.everyplace === 1 ? "skill" : "skills" }}
                <div v-if="row.skills.elsewhere" class="text-muted">{{ row.skills.elsewhere }} local</div>
              </div>
              <span v-else class="text-dimmed">–</span>
              <div>
                <template v-if="row.mcp?.configured">
                  {{ row.mcp.configured }} MCP {{ row.mcp.configured === 1 ? 'entry' : 'entries' }}
                  <div v-if="row.mcp.executor" class="text-muted">{{ row.mcp.executor }} via Executor</div>
                </template>
                <span v-else class="text-dimmed">{{ row.mcp === null ? 'MCP unreadable' : row.mcp || row.id === 'gemini' ? '–' : 'MCP unchecked' }}</span>
              </div>
              <div>
                <span v-if="row.instructions">Instructions · {{ row.instructions }}</span>
                <div v-if="row.memoryFiles" class="text-muted">{{ row.memoryFiles }} memory {{ row.memoryFiles === 1 ? 'file' : 'files' }}</div>
              </div>
            </div>
          </div>
          <div class="flex flex-wrap gap-x-5 gap-y-2 text-sm">
            <button v-for="view in (['skills', 'connections', 'instructions'] as const)" :key="view" type="button" class="cursor-pointer underline underline-offset-4" @click="emit('go', view)">Review {{ view }}</button>
          </div>
          <p class="text-xs text-muted">Routes and MCP entries show settings. Doctor doesn’t test connections.</p>
        </div>
      </details>
    </section>

    <details v-if="startup.rows.length" class="text-sm">
      <summary class="cursor-pointer text-muted">Startup context · about {{ startup.total.toLocaleString("en") }} tokens</summary>
      <div class="mt-4 flex flex-col gap-2.5">
        <div v-for="row in startup.rows" :key="row.kind + row.name" class="grid grid-cols-[minmax(0,10rem)_1fr_4rem] items-center gap-3">
          <span class="truncate" :class="row.kind === 'skill' && 'font-mono text-sm'">{{ row.name }}</span>
          <span class="h-2 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
            <span class="block h-full rounded-full bg-quiet" :style="{ width: `${Math.max(2, (row.tokens / startup.max) * 100)}%` }" />
          </span>
          <span class="text-right text-xs text-muted tabular-nums">{{ row.tokens.toLocaleString("en") }}</span>
        </div>
        <p v-if="startup.more" class="text-xs text-dimmed">and {{ startup.more }} more</p>
        <p class="text-sm text-muted">Includes skill names and descriptions, plus the full text of instructions.</p>
      </div>
    </details>
    <PairModal v-model:open="pairing" :workspace="workspace" @refresh="refresh()" />
  </div>
</template>
