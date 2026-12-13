<script setup lang="ts">
import { errorRate, formatDuration, formatPercent, machineIds, shortDay, summarize, totalTime } from "../../../shared/usage-view"
import type { Ranked, UsageRange, UsageRow } from "../../../shared/usage-view"
import type { WorkspaceDetail } from "../Workspace.vue"
import { useClipboard } from "@vueuse/core"
import { cliPrefix, usageShareCommand } from "../../utils/action-prompt"
import CopyPrompt from "./CopyPrompt.vue"
import PageHeader from "./PageHeader.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const cli = cliPrefix(origin, archive)
const { copy, copied, text: copiedText } = useClipboard({ legacy: true })
const commands = [
  { title: "Review local history", command: `${cli} usage` },
  { title: "Share daily totals", command: usageShareCommand(origin, props.workspace.id, archive) },
]
const toast = useToast()
const savingAccess = ref(false)
const allowed = ref(props.workspace.agentUsageAccess)
watch(() => props.workspace.agentUsageAccess, enabled => { allowed.value = enabled })

async function changeAccess() {
  savingAccess.value = true
  try {
    const { enabled } = await $fetch<{ enabled: boolean }>(`/api/workspaces/${props.workspace.id}/usage-access`, {
      method: "POST", body: { enabled: !allowed.value },
    })
    allowed.value = enabled
    emit("refresh")
  } catch {
    toast.add({ title: "Couldn't change connector usage access. Try again.", color: "error" })
  } finally {
    savingAccess.value = false
  }
}
const intro = { icon: "i-mingcute-chart-line-line", text: "See which skills and MCP tools your agents use, and how long they take. Only daily totals leave your computer." }
const now = useClock(60_000)
const rows = ref<UsageRow[]>()
const failed = ref(false)
const loading = ref(false)
const range = ref<UsageRange>(30)
const machineId = ref("")
const expanded = ref<string[]>([])

async function load() {
  loading.value = true
  failed.value = false
  try {
    const data = await $fetch<{ rows: UsageRow[] }>(`/api/workspaces/${props.workspace.id}/usage`)
    rows.value = data.rows
    if (!data.rows.some(row => row.machineId === machineId.value)) machineId.value = ""
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}
onMounted(load)

const machines = computed(() => machineIds(rows.value ?? []).map(id => ({ id, name: props.workspace.machines.find(m => m.id === id)?.name ?? "Removed computer" })))
const summary = computed(() => summarize(rows.value ?? [], { range: range.value, machineId: machineId.value || undefined, now: now.value.getTime() }))
const hasRows = computed(() => !!rows.value?.length)
const peak = computed(() => Math.max(0, ...summary.value.days.map(d => d.calls)))
const n = (value: number) => value.toLocaleString("en")
const calls = (value: number) => `${n(value)} ${value === 1 ? "call" : "calls"}`

const stats = computed(() => {
  const { totals } = summary.value
  const rate = errorRate(totals.activity)
  return [
    { label: "Sessions", value: n(totals.sessions) },
    { label: "Tool and skill calls", value: n(totals.activity.calls) },
    { label: "Errors", value: formatPercent(rate), note: rate == null ? "" : `${n(totals.activity.errors)} failed` },
    { label: "MCP time", value: formatDuration(totalTime(totals.mcp)), note: totals.mcp.calls && totals.mcp.timed < totals.mcp.calls ? `${n(totals.mcp.timed)} of ${n(totals.mcp.calls)} timed` : "" },
  ]
})
const sections = computed(() => [
  { title: "Servers reported by agents", rows: summary.value.mcpServers },
  { title: "MCP tools", rows: summary.value.mcpTools },
  { title: "Built-in tools", rows: summary.value.builtins },
  { title: "Skills", rows: summary.value.skills },
])
const rangeLabel = computed(() => (range.value === 7 ? "7 UTC days" : "30 UTC days"))
const timing = (r: Ranked) => (r.avgMs == null ? "–" : formatDuration(r.avgMs))
</script>

<template>
  <div class="flex flex-col gap-8" :class="!hasRows && !failed && rows ? 'my-auto py-8' : 'max-w-[45rem]'">
    <PageHeader title="Usage" :intro="!hasRows && !failed && rows ? intro : undefined">
      <CopyPrompt action="usage" :workspace="workspace" />
      <UiButton icon="i-lucide-refresh-cw" label="Refresh" variant="outline" :loading="loading" @click="load" />
    </PageHeader>

    <section class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-default p-3 text-sm">
      <div class="space-y-1">
        <h2 class="font-medium">Connector access to usage</h2>
        <p class="text-muted">Allow all your authorized Everyplace connectors to read shared totals, including tool and server names. This does not start uploading from your computers.</p>
        <p v-if="workspace.agentAccess === 'off'" class="text-muted">Library access is off. Enable it on Home before connectors can read usage.</p>
      </div>
      <UiButton variant="outline" :label="allowed ? 'Revoke usage access' : 'Allow usage access'" :loading="savingAccess" :disabled="savingAccess || (!allowed && workspace.agentAccess === 'off')" @click="changeAccess" />
    </section>

    <div v-if="failed" role="alert" class="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <span class="text-error">Couldn't load usage. {{ rows ? "Showing the last loaded data." : "Check your connection and try again." }}</span>
      <UiButton size="sm" variant="outline" label="Try again" :loading="loading" @click="load" />
    </div>

    <details v-if="rows" :open="!hasRows" class="mx-auto w-full max-w-xl text-sm">
      <summary class="cursor-pointer font-medium">Usage setup commands</summary>
      <section class="mt-3 space-y-4">
        <div v-for="step in commands" :key="step.title" class="space-y-1">
          <h2 class="font-medium">{{ step.title }}</h2>
          <div class="flex items-center gap-2 rounded-md bg-elevated p-2">
            <code class="min-w-0 flex-1 text-xs wrap-anywhere">{{ step.command }}</code>
            <UiButton size="sm" variant="ghost" :icon="copied && copiedText === step.command ? 'i-lucide-check' : 'i-lucide-copy'" :aria-label="`Copy command to ${step.title.toLowerCase()}`" @click="copy(step.command)" />
          </div>
        </div>
        <p class="text-xs text-muted">Local history has no expiry. Sharing sends names, counts, errors and timings from all projects for the last 30 days to this workspace, including activity before pairing. Everyplace connectors need separate usage access to see those totals.</p>
      </section>
    </details>

    <div v-if="!rows && !failed" class="space-y-3" aria-busy="true" aria-label="Loading usage">
      <UiSkeleton class="h-16 w-full" />
      <UiSkeleton class="h-32 w-full" />
    </div>

    <template v-else-if="hasRows">
      <div class="flex flex-wrap items-center gap-2">
        <div class="inline-flex rounded-md border border-default p-0.5" role="group" aria-label="Period">
          <button
            v-for="days in ([7, 30] as const)"
            :key="days"
            type="button"
            class="rounded px-2.5 py-1 text-sm text-muted aria-pressed:bg-elevated aria-pressed:text-highlighted"
            :aria-pressed="range === days"
            @click="range = days"
          >
            {{ days }} days
          </button>
        </div>
        <select v-if="machines.length > 1" v-model="machineId" aria-label="Computer" class="max-w-full rounded-md border border-default bg-transparent px-2 py-1.5 text-sm">
          <option value="">All computers</option>
          <option v-for="machine in machines" :key="machine.id" :value="machine.id">{{ machine.name }}</option>
        </select>
        <span class="text-xs text-dimmed">Last {{ rangeLabel }}, ending today</span>
      </div>

      <p v-if="summary.empty" role="status" class="text-sm text-muted">No usage in this period{{ machineId ? " on this computer" : "" }}.</p>

      <template v-else>
        <dl class="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-4">
          <div v-for="stat in stats" :key="stat.label">
            <dt class="text-xs text-muted">{{ stat.label }}</dt>
            <dd class="text-xl font-semibold tabular-nums text-highlighted">{{ stat.value }}</dd>
            <dd v-if="stat.note" class="text-xs text-dimmed">{{ stat.note }}</dd>
          </div>
        </dl>

        <section class="space-y-2" aria-labelledby="usage-trend">
          <h2 id="usage-trend" class="text-sm font-medium">Daily activity</h2>
          <ol class="flex h-24 items-end gap-px" aria-label="Tool and skill calls per day">
            <li v-for="day in summary.days" :key="day.day" class="flex h-full min-w-0 flex-1 items-end" :title="`${shortDay(day.day)}: ${calls(day.calls)}, ${day.errors} failed, ${day.sessions} sessions`">
              <span class="block w-full rounded-t-sm" :class="day.calls ? 'bg-inverted/70' : 'bg-elevated'" :style="{ height: day.calls ? `${Math.max(4, (day.calls / peak) * 100)}%` : '2px' }" />
              <span class="sr-only">{{ shortDay(day.day) }}: {{ calls(day.calls) }}, {{ day.errors }} failed, {{ day.sessions }} sessions</span>
            </li>
          </ol>
          <div class="flex justify-between text-xs text-dimmed tabular-nums">
            <span>{{ shortDay(summary.days[0]!.day) }}</span>
            <span>Peak {{ calls(peak) }}</span>
            <span>{{ shortDay(summary.days.at(-1)!.day) }}</span>
          </div>
        </section>

        <section v-if="summary.sessions.length" class="space-y-2" aria-labelledby="usage-sessions">
          <h2 id="usage-sessions" class="text-sm font-medium">Sessions</h2>
          <ul class="flex flex-wrap gap-x-5 gap-y-1 text-sm">
            <li v-for="s in summary.sessions" :key="s.key" class="flex items-baseline gap-1.5">
              <span class="font-medium capitalize">{{ s.name }}</span>
              <span class="text-muted tabular-nums">{{ n(s.calls) }}</span>
              <span class="text-xs text-dimmed">{{ s.timed ? `${formatDuration(s.durationMs)} total` : "time unknown" }}</span>
            </li>
          </ul>
        </section>

        <template v-for="(section, index) in sections" :key="section.title">
          <section v-if="section.rows.length" class="space-y-2" :aria-labelledby="`usage-${index}`">
            <h2 :id="`usage-${index}`" class="text-sm font-medium">{{ section.title }}</h2>
            <ul class="divide-y divide-default text-sm">
              <li v-for="r in expanded.includes(section.title) ? section.rows : section.rows.slice(0, 8)" :key="r.key" class="py-2">
                <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <span class="min-w-0 wrap-anywhere">
                    <span class="font-medium">{{ r.name }}</span>
                    <span v-if="section.title === 'MCP tools'" class="ml-1.5 text-xs text-muted">{{ r.server || "unknown server" }}</span>
                  </span>
                  <span class="flex flex-wrap gap-x-3 text-xs text-muted tabular-nums">
                    <span>{{ calls(r.calls) }}</span>
                    <span :class="r.errors > 0 && 'text-error'">{{ r.errors ? `${n(r.errors)} failed (${formatPercent(errorRate(r))})` : "no errors" }}</span>
                    <span>avg {{ timing(r) }}{{ r.timed && r.timed < r.calls ? ` (${n(r.timed)} timed)` : "" }}</span>
                  </span>
                </div>
                <span class="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
                  <span class="block h-full rounded-full bg-inverted/70" :style="{ width: `${Math.max(2, (r.calls / section.rows[0]!.calls) * 100)}%` }" />
                </span>
              </li>
            </ul>
            <button
              v-if="section.rows.length > 8"
              type="button"
              class="text-xs text-muted hover:underline"
              :aria-expanded="expanded.includes(section.title)"
              @click="expanded = expanded.includes(section.title) ? expanded.filter(t => t !== section.title) : [...expanded, section.title]"
            >
              {{ expanded.includes(section.title) ? "Show fewer" : `Show all ${section.rows.length}` }}
            </button>
          </section>
        </template>

        <p class="text-xs text-muted">Sessions span the first and last observed events, including idle time. Codex skill reads count alongside the tool that opened the file. A dash means the time was unavailable.</p>
      </template>
    </template>
  </div>
</template>
