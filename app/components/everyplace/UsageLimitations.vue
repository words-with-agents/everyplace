<script setup lang="ts">
import type { WorkspaceDetail } from "../Workspace.vue"

interface Group {
  tool_name: string | null
  feedback_type: keyof typeof labels
  reports: number
  blocked: number
  completed: number
  unknown: number
}
interface Report {
  coverage: { reportingMachines: number; expectedMachines: number; completeDays: number }
  machines: { id: string; name: string; reporting: boolean }[]
  rows: Group[]
  praise: Group[]
  nextPage: number | null
}

const labels = { issue: "Issue", missing_capability: "Missing capability", praise: "Praise", other: "Other" }
const fields = { server: "Connection", tool: "Tool" }
const outcomes = { blocked: "Blocked", completed: "Completed", unknown: "Unknown" }
const props = defineProps<{ workspace: WorkspaceDetail }>()
const machineId = useComputerScope()
const days = ref(7)
const page = ref(1)
const defaults = { server: "", tool: "", impact: "", minReports: "" }
const draft = ref({ ...defaults })
const filters = ref(defaults)
const data = shallowRef<Report>()
const failed = ref(false)
const refresh = ref(0)
const machines = computed(() => props.workspace.machines.filter(m => !m.skillsOnly))
const restricted = computed(() => !!machineId.value && !machines.value.some(m => m.id === machineId.value))
const groups = computed(() => data.value ? [...data.value.rows, ...data.value.praise] : [])
const missing = computed(() => data.value?.machines.filter(m => !m.reporting && (!machineId.value || machineId.value === m.id)).map(m => m.name))
const loading = computed(() => !restricted.value && !failed.value && !data.value)

function apply() {
  filters.value = { ...draft.value }
}
function reset() {
  draft.value = { ...defaults }
  apply()
}
watch([machineId, days, filters], () => { page.value = 1 })
watch([machineId, days, filters, page, refresh, restricted], async (_, __, onCleanup) => {
  data.value = undefined
  failed.value = false
  if (restricted.value) return
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const { signal } = controller
  const { server, tool, minReports, impact } = filters.value
  try {
    const report = await $fetch<Report>(`/api/workspaces/${props.workspace.id}/limitations`, {
      signal, query: {
        days: days.value, page: page.value, machineId: machineId.value || undefined,
        server: server || undefined, tool: tool || undefined, minReports: minReports || undefined, impact: impact || undefined,
      },
    })
    if (!signal.aborted) data.value = report
  } catch {
    if (!signal.aborted) failed.value = true
  }
}, { immediate: true })
</script>

<template>
  <section class="flex min-w-0 flex-col gap-5 text-sm max-sm:[&_:is(input,select)]:text-base max-sm:[&_:is(button,input,select,summary)]:min-h-11 max-sm:[&_button]:min-w-11" aria-label="Limitations">
    <header class="flex flex-wrap items-center justify-between gap-3">
      <h2 class="text-lg font-semibold">MCP limitations</h2>
      <div class="flex min-w-0 flex-wrap items-center gap-3">
        <select v-model="machineId" class="max-w-full cursor-pointer bg-default pointer-coarse:min-h-11" aria-label="Computer">
          <option value="">All computers</option>
          <option v-if="restricted" :value="machineId">Skills only</option>
          <option v-for="m in machines" :key="m.id" :value="m.id">{{ m.name }}</option>
        </select>
        <select v-model="days" class="cursor-pointer bg-default pointer-coarse:min-h-11" aria-label="Period">
          <option :value="1">Today</option><option :value="7">Last 7 days</option><option :value="30">Last 30 days</option>
        </select>
        <UiButton variant="ghost" size="sm" icon="i-lucide-refresh-cw" aria-label="Refresh limitations" :loading="loading" :disabled="restricted" @click="refresh++" />
      </div>
    </header>
    <form v-if="!restricted" class="grid grid-cols-2 items-end gap-3 lg:grid-cols-[repeat(4,minmax(0,1fr))_auto]" aria-label="Filter limitations" @submit.prevent="apply">
      <label v-for="(label, name) in fields" :key="name" class="grid min-w-0 gap-1">
        {{ label }}
        <input v-model.trim="draft[name]" type="search" data-slot="input" placeholder="Exact name" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_:\-]{0,63}" title="Enter one name without a dot or spaces" autocomplete="off" spellcheck="false">
      </label>
      <label class="grid min-w-0 gap-1">
        Minimum reports
        <input v-model="draft.minReports" data-slot="input" type="number" min="1" step="1" placeholder="1">
      </label>
      <label class="grid min-w-0 gap-1">
        Task impact
        <select v-model="draft.impact" data-slot="select-trigger" class="cursor-pointer pointer-coarse:min-h-11">
          <option value="">Any outcome</option>
          <option v-for="(label, outcome) in outcomes" :key="outcome" :value="outcome">{{ label }}</option>
        </select>
      </label>
      <div class="col-span-2 flex items-center gap-1 lg:col-span-1">
        <UiButton type="submit" label="Apply" :loading="loading" />
        <UiButton type="button" label="Clear" variant="ghost" @click="reset" />
      </div>
    </form>

    <p v-if="restricted" role="status">This computer syncs skills only. Select another computer to see reports.</p>
    <div v-else-if="failed" role="alert" class="flex flex-wrap items-center gap-2 text-error">
      <UiIcon name="i-lucide-alert-circle" /> Couldn't load limitations.
      <UiButton variant="ghost" label="Try again" @click="refresh++" />
    </div>
    <p v-else-if="!data" role="status">Loading limitations…</p>
    <template v-else>
      <div role="status" class="space-y-1 text-muted tabular-nums">
        <p>Computers synced {{ data.coverage.reportingMachines }}/{{ data.coverage.expectedMachines }} · Full days covered {{ data.coverage.completeDays }}/{{ days }} (UTC)</p>
        <p v-if="missing?.length" class="wrap-anywhere">No counts from {{ missing.join(', ') }}.</p>
      </div>
      <p v-if="!data.coverage.expectedMachines">Pair a computer with full access to share limitation counts.</p>
      <p v-else-if="!data.coverage.reportingMachines">No counts shared in this period. Check sync settings on each computer.</p>
      <p v-else-if="!groups.length" role="status">No reports match this period and these filters.</p>
      <ul v-else class="divide-y divide-surface">
        <li v-for="row in groups" :key="[row.tool_name, row.feedback_type].join(':')" class="grid grid-cols-1 items-center gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_20rem]">
          <div class="min-w-0">
            <h3 class="font-medium wrap-anywhere">{{ row.tool_name ?? 'Tool name unavailable' }}</h3>
            <p class="text-muted">{{ labels[row.feedback_type] }}</p>
          </div>
          <dl class="grid grid-cols-4 gap-1 tabular-nums wrap-anywhere sm:text-right">
            <div v-for="(label, key) in { reports: 'Reports', ...outcomes }" :key="key">
              <dt class="text-xs text-muted">{{ label }}</dt>
              <dd :class="key === 'blocked' && row.blocked ? 'font-medium text-action' : ''">{{ row[key].toLocaleString('en') }}</dd>
            </div>
          </dl>
        </li>
      </ul>
      <nav v-if="page > 1 || data.nextPage" class="flex items-center justify-between gap-2" aria-label="Limitation pages">
        <UiButton variant="outline" label="Previous" :disabled="page === 1" @click="page--" />
        <span class="tabular-nums">Page {{ page }}</span>
        <UiButton variant="outline" label="Next" :disabled="!data.nextPage" @click="page++" />
      </nav>
      <details :open="!data.coverage.reportingMachines && !!data.coverage.expectedMachines" class="max-w-[65ch] space-y-2">
        <summary class="cursor-pointer font-medium pointer-coarse:min-h-11">Sync settings</summary>
        <p>Check the workspace on each computer with <code>everyplace status</code>. Run <code>everyplace limitations --sync</code> to upload saved daily counts and sync new ones automatically.</p>
        <p>Other computers with full access to the workspace can read these counts. Report text stays on the computer that recorded it.</p>
        <p>To share a tool name, add <code>--limitation-tool server.tool</code> for each approved name. Use <code>--pause</code> to stop syncing or <code>--withdraw</code> to also remove shared counts.</p>
      </details>
    </template>
  </section>
</template>
