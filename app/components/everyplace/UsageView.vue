<script setup lang="ts">
import LoadError from "./LoadError.vue"
// The page follows T3 Code's usage page (https://github.com/pingdotgg/t3code, MIT License,
// Copyright (c) 2025 T3 Tools Inc.): header filters, headline figure, provider list, chart,
// totals, share bars and the model breakdown.
import { useEventListener, useLocalStorage } from "@vueuse/core"
import { formatShare, formatTokens, formatUsd, mergeUsage, PROVIDER_ORDER, PROVIDERS } from "../../../shared/usage-cost"
import type { ModelPrice, ModelTotals, UsageProvider } from "../../../shared/usage-cost"
import { machineIds, shortDay, summarize, usageRanges, utcDay } from "../../../shared/usage-view"
import type { UsageRange, UsageRow } from "../../../shared/usage-view"
import type { WorkspaceDetail } from "../Workspace.vue"
import FleetJobs from "./FleetJobs.vue"
import CopyPrompt from "./CopyPrompt.vue"
import PageHeader from "./PageHeader.vue"
import UsageActivity from "./UsageActivity.vue"
import UsageChart from "./UsageChart.vue"
import UsagePrices from "./UsagePrices.vue"
import UsageShareBar from "./UsageShareBar.vue"
import UsageSharing from "./UsageSharing.vue"

const UsageLimitations = defineAsyncComponent(() => import("./UsageLimitations.vue"))
const UsageLimits = defineAsyncComponent(() => import("./UsageLimits.vue"))
type Metric = "cost" | "tokens" | "limits"
const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const preferences = useLocalStorage("everyplace:usage", { range: 30 as UsageRange, metric: "cost" as Metric, hidden: [] as UsageProvider[], prices: {} as Record<string, ModelPrice> })
const { data: session } = useEveryplaceSession()
const canSeeLimits = computed(() => session.value?.user?.views.includes("teleproxy"))
const now = useClock(60_000)
const todayMs = computed(() => Date.parse(utcDay(now.value.getTime())))
const rows = shallowRef<UsageRow[]>()
const failed = ref(false)
const loading = ref(false)
const scope = useComputerScope()
const removedId = ref("")
const machineId = computed(() => scope.value || removedId.value)
function selectComputer(id: string) {
  const paired = props.workspace.machines.some(m => m.id === id)
  removedId.value = paired ? "" : id
  scope.value = paired ? id : ""
}
watch(scope, id => { if (id) removedId.value = "" })
const breakdown = ref<"model" | "time">("model")
const pricesOpen = ref(false)
const priceFocus = ref<string>()
const selected = ref<string>()
const limitsKey = ref(0)

async function load() {
  loading.value = true
  failed.value = false
  limitsKey.value++
  try {
    const data = await $fetch<{ rows: UsageRow[] }>(`/api/workspaces/${props.workspace.id}/usage`)
    rows.value = data.rows
    if (!data.rows.some(row => row.machineId === removedId.value)) removedId.value = ""
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}
onMounted(load)

const range = computed({ get: () => preferences.value.range, set: (days) => { preferences.value.range = days } })
const metric = computed({ get: () => (preferences.value.metric === "limits" && !canSeeLimits.value ? "cost" : preferences.value.metric), set: (value) => { preferences.value.metric = value } })
const prices = computed({ get: () => preferences.value.prices, set: (value) => { preferences.value.prices = value } })
const hidden = computed(() => preferences.value.hidden)
const hasJobs = computed(() => props.workspace.machines.some(m => m.sharesJobs))
const tab = ref<"agents" | "jobs" | "limitations">("agents")
const showAgents = computed(() => tab.value === "agents")
watch(hasJobs, enabled => { if (!enabled && tab.value === "jobs") tab.value = "agents" })
const hasRows = computed(() => !!rows.value?.length)
const machines = computed(() => machineIds(rows.value ?? []).map(id => ({ id, name: props.workspace.machines.find(m => m.id === id)?.name ?? "Removed computer" })))
const options = computed(() => ({ range: range.value, machineId: machineId.value || undefined, now: todayMs.value }))
const merged = computed(() => mergeUsage(rows.value ?? [], { ...options.value, hidden: hidden.value, prices: prices.value }))
const activity = computed(() => summarize(rows.value ?? [], options.value))
const showing = computed<"cost" | "tokens">(() => (metric.value === "tokens" ? "tokens" : "cost"))
const providers = computed(() => merged.value.providers.map(p => p.provider))
const peak = computed(() => Math.max(0, ...merged.value.models.map(m => (showing.value === "tokens" ? m.totalTokens : m.costUsd))))
const periods = computed(() => merged.value.days.toReversed())
const selectedModel = computed(() => merged.value.models.find(m => `${m.provider}:${m.model}` === selected.value))
const sessions = (count: number) => `${count.toLocaleString("en")} ${count === 1 ? "session" : "sessions"}`

const metricOptions = computed<{ value: Metric; label: string }[]>(() => [{ value: "cost", label: "Cost" }, { value: "tokens", label: "Tokens" }, ...(canSeeLimits.value ? [{ value: "limits" as const, label: "Limits" }] : [])])
const periodsWithKeys = usageRanges.map((days, index) => ({ days, key: String(index + 2) }))
const ignoreShortcut = (event: KeyboardEvent) => !showAgents.value || !hasRows.value || event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.metaKey
useEventListener("keydown", (event: KeyboardEvent) => {
  if (ignoreShortcut(event) || !event.ctrlKey || !event.shiftKey || metric.value === "limits") return
  if (document.querySelector('[role="dialog"], [role="menu"]')) return
  if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches("input, textarea, select"))) return
  const period = periodsWithKeys.find(option => event.code === `Digit${option.key}`)
  if (!period) return
  range.value = period.days
  event.preventDefault()
})

function selectMetricShortcut(event: KeyboardEvent) {
  if (ignoreShortcut(event) || event.ctrlKey || event.shiftKey) return
  const option = metricOptions.value.find(option => option.label[0]?.toLowerCase() === event.key.toLowerCase())
  if (!option) return
  metric.value = option.value
  event.preventDefault()
}
const computerLabel = computed(() => (!machineId.value ? "All computers" : props.workspace.machines.find(m => m.id === machineId.value)?.name ?? "Removed computer"))
const providerLabel = computed(() => {
  const visible = PROVIDER_ORDER.filter(p => !hidden.value.includes(p))
  return visible.length === PROVIDER_ORDER.length ? "All providers" : visible.length === 0 ? "No providers" : visible.length === 1 ? PROVIDERS[visible[0]!].label : `${visible.length} providers`
})
const computerItems = computed(() => [
  [{ label: "All computers", type: "checkbox" as const, checked: !machineId.value, onUpdateChecked: () => selectComputer("") }],
  machines.value.map(m => ({ label: m.name, type: "checkbox" as const, checked: machineId.value === m.id, onUpdateChecked: () => selectComputer(m.id) })),
  [{ label: "Model prices", icon: "i-lucide-sliders-horizontal", onSelect: () => { priceFocus.value = undefined; pricesOpen.value = true } }],
])
const providerItems = computed(() => [
  [{ label: "All providers", type: "checkbox" as const, checked: !hidden.value.length, onUpdateChecked: (on: boolean) => { preferences.value.hidden = on ? [] : [...PROVIDER_ORDER] } }],
  PROVIDER_ORDER.map(p => ({
    label: PROVIDERS[p].label, icon: PROVIDERS[p].icon, type: "checkbox" as const, checked: !hidden.value.includes(p),
    onUpdateChecked: (on: boolean) => { preferences.value.hidden = PROVIDER_ORDER.filter(e => (e === p ? !on : hidden.value.includes(e))) },
  })),
])

const segments = computed(() => {
  const values = showing.value === "tokens" ? merged.value.tokens : merged.value.categoryCost
  return [
    { label: "Input", value: values.input, color: "var(--quiet)" },
    { label: "Cache read", value: values.cacheRead, color: "color-mix(in oklab, var(--quiet) 45%, var(--canvas))" },
    { label: "Cache write", value: values.cacheWrite, color: "var(--accent-ink)" },
    { label: "Output", value: values.output, color: "var(--ink)" },
  ]
})
const totals = computed(() => [
  { label: "Processed tokens", value: formatTokens(merged.value.totalTokens) },
  { label: "Cached input", value: formatTokens(merged.value.tokens.cacheRead) },
  { label: "Uncached input", value: formatTokens(merged.value.tokens.input) },
  { label: "Cache write", value: formatTokens(merged.value.tokens.cacheWrite) },
  { label: "Output", value: formatTokens(merged.value.tokens.output) },
  { label: "Cache savings", value: formatUsd(merged.value.cacheSavingsUsd) },
])
const sortedModels = computed(() => (breakdown.value === "model" && showing.value === "tokens" ? merged.value.models.toSorted((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd) : merged.value.models))
const modelShare = (m: ModelTotals) => (showing.value === "tokens" ? m.tokenShare : m.priced ? m.costShare : null)
const cacheHitRate = (m: ModelTotals) => { const input = m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite; return input ? m.tokens.cacheRead / input : null }
const perMillion = (m: ModelTotals) => (m.priced && m.totalTokens ? formatUsd((m.costUsd / m.totalTokens) * 1_000_000) : "–")
const setPrice = (model: string) => { selected.value = undefined; priceFocus.value = model; pricesOpen.value = true }
const toggle = "rounded px-2 py-1 max-sm:min-w-11 max-sm:px-1 text-sm text-muted aria-pressed:bg-elevated aria-pressed:text-highlighted aria-pressed:font-medium"
</script>

<template>
  <div class="flex min-w-0 flex-col gap-6">
    <PageHeader title="Usage">
      <template v-if="showAgents" #default>
        <CopyPrompt action="usage" :workspace="workspace" />
        <UiButton v-if="!failed" icon="i-lucide-refresh-cw" size="sm" variant="ghost" :aria-label="metric === 'limits' ? 'Refresh limits' : 'Refresh usage'" :loading="loading" @click="load" />
      </template>
    </PageHeader>
    <div class="inline-flex self-start rounded-md border border-default p-0.5 max-sm:*:min-h-11 pointer-coarse:*:min-w-11" role="group" aria-label="Usage type">
      <button type="button" :class="toggle" :aria-pressed="showAgents" @click="tab = 'agents'">Agents</button>
      <button v-if="hasJobs" type="button" :class="toggle" :aria-pressed="tab === 'jobs'" @click="tab = 'jobs'">Jobs</button>
      <button type="button" :class="toggle" :aria-pressed="tab === 'limitations'" @click="tab = 'limitations'">Limitations</button>
    </div>
    <UsageLimitations v-if="tab === 'limitations'" :workspace="workspace" />
    <FleetJobs v-if="tab === 'jobs'" :workspace="workspace" analytics />
    <div v-if="showAgents && (hasRows || (!rows && !failed))" :inert="!rows" class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-default pb-3">
      <div class="flex min-w-0 items-center gap-4 text-sm font-medium">
        <UiDropdownMenu v-if="metric !== 'limits'" v-slot="{ trigger }" :items="computerItems" :content="{ align: 'start' }">
          <button v-bind="trigger" type="button" class="inline-flex min-w-0 items-center gap-1"><span class="truncate">{{ computerLabel }}</span><UiIcon name="i-lucide-chevron-down" /></button>
        </UiDropdownMenu>
        <UiDropdownMenu v-slot="{ trigger }" :items="providerItems" :content="{ align: 'start' }">
          <button v-bind="trigger" type="button" class="inline-flex min-w-0 items-center gap-1"><span class="truncate">{{ providerLabel }}</span><UiIcon name="i-lucide-chevron-down" /></button>
        </UiDropdownMenu>
      </div>
      <div class="flex flex-wrap items-center gap-2 max-sm:w-full max-sm:justify-between">
        <div v-if="metric !== 'limits'" class="inline-flex rounded-md border border-default p-0.5" role="group" aria-label="Usage period">
          <button v-for="{ days, key } in periodsWithKeys" :key="days" :title="`${days} days (Ctrl + Shift + ${key})`" :aria-keyshortcuts="`Control+Shift+${key}`" type="button" :class="toggle" :aria-pressed="range === days" @click="range = days">{{ days }} days</button>
        </div>
        <div class="inline-flex rounded-md border border-default p-0.5" role="group" aria-label="Usage metric" @keydown="selectMetricShortcut">
          <button v-for="option in metricOptions" :key="option.value" :title="`${option.label} (${option.label[0]})`" :aria-keyshortcuts="option.label[0]" type="button" :class="toggle" :aria-pressed="metric === option.value" @click="metric = option.value">{{ option.label }}</button>
        </div>
      </div>
    </div>

    <LoadError
      v-if="showAgents && failed" title="Usage unavailable" label="Retry usage"
      :description="rows ? 'Showing the last loaded data.' : undefined" :loading="loading" @retry="load"
    />

    <div v-if="showAgents && !rows && !failed" class="flex flex-col gap-6" aria-busy="true" aria-label="Loading usage">
      <div class="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div class="flex flex-col gap-5">
          <div class="flex flex-col gap-1"><UiSkeleton class="h-10 w-32" /><UiSkeleton class="h-5 w-40" /></div>
          <div class="flex flex-col gap-1"><UiSkeleton class="h-5 w-full" /><UiSkeleton class="h-4 w-40" /></div>
        </div>
        <div class="flex flex-col gap-3"><UiSkeleton class="h-7 w-28" /><UiSkeleton class="h-50 w-full sm:h-62" /></div>
      </div>
      <div class="flex flex-col gap-2">
        <UiSkeleton class="h-7 w-20" />
        <div class="grid grid-cols-2 gap-4 py-1 sm:grid-cols-3 lg:grid-cols-6">
          <div v-for="item in totals" :key="item.label" class="flex flex-col gap-0.5"><UiSkeleton class="h-4 w-20" /><UiSkeleton class="h-6 w-12" /></div>
        </div>
      </div>
      <UiSkeleton class="h-16 w-full max-w-2xl" />
      <UiSkeleton class="h-32 w-full" />
    </div>

    <p v-else-if="showAgents && !hasRows && rows" class="max-w-[60ch] text-sm text-muted">No usage shared yet. Share it with the commands below. Only daily totals leave your computer.</p>

    <template v-else-if="showAgents && hasRows">
      <UsageLimits v-if="metric === 'limits'" :workspace="workspace" :hidden="hidden" :refresh-key="limitsKey" />

      <p v-else-if="merged.empty && activity.empty" role="status" class="text-sm text-muted">No usage in this period{{ machineId ? " on this computer" : "" }}.</p>

      <template v-else>
        <section class="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
          <div class="flex min-w-0 flex-col gap-5">
            <div class="flex flex-col gap-1">
              <p class="text-4xl font-semibold tabular-nums text-highlighted">{{ showing === "cost" ? formatUsd(merged.costUsd) : formatTokens(merged.totalTokens) }}</p>
              <p class="inline-flex items-center gap-1 text-sm text-muted">
                <span>{{ sessions(merged.sessions) }}{{ showing === "cost" ? " · API estimate" : "" }}</span>
                <UiTooltip v-slot="{ trigger }" v-if="showing === 'cost' && merged.unpricedShare > 0" :text="`API estimate excludes ${formatShare(merged.unpricedShare)} unpriced records.`">
                  <button v-bind="trigger" type="button" class="inline-flex" aria-label="Unpriced usage details"><UiIcon name="i-lucide-info" class="size-3" /></button>
                </UiTooltip>
              </p>
            </div>
            <div v-for="p in merged.providers" :key="p.provider" class="flex flex-col gap-1">
              <dl class="flex items-baseline justify-between gap-4">
                <dt class="flex min-w-0 items-center gap-2 text-sm text-highlighted">
                  <span aria-hidden="true" class="size-2 shrink-0 rounded-full" :style="{ backgroundColor: PROVIDERS[p.provider].color }" />
                  <UiIcon :name="PROVIDERS[p.provider].icon" class="size-4 shrink-0" />
                  <span class="flex min-w-0 flex-wrap items-baseline gap-x-2"><span class="truncate">{{ PROVIDERS[p.provider].label }}</span><span class="shrink-0 whitespace-nowrap text-xs text-muted tabular-nums">{{ sessions(p.sessions) }}</span></span>
                </dt>
                <dd class="shrink-0 text-sm font-medium tabular-nums text-highlighted">{{ showing === "cost" ? formatUsd(p.costUsd) : formatTokens(p.totalTokens) }}</dd>
              </dl>
              <p class="text-xs text-muted">{{ showing === "cost" ? `${formatShare(p.costShare)} of cost · ${formatTokens(p.totalTokens)} tokens` : `${formatShare(p.tokenShare)} of tokens · ${formatUsd(p.costUsd)}` }}</p>
            </div>
          </div>
          <div class="flex min-w-0 flex-col gap-3">
            <h2 class="text-lg font-semibold">{{ showing === "tokens" ? "Daily processed tokens" : "Daily cost" }}</h2>
            <UsageChart :days="merged.days" :providers="providers" :metric="showing" />
          </div>
        </section>

        <section class="flex flex-col gap-2">
          <h2 class="text-lg font-semibold">Totals</h2>
          <dl class="grid grid-cols-2 gap-4 py-1 sm:grid-cols-3 lg:grid-cols-6">
            <div v-for="item in totals" :key="item.label" class="flex min-w-0 flex-col gap-0.5">
              <dt class="text-xs text-muted">{{ item.label }}</dt>
              <dd class="text-base font-medium tabular-nums text-highlighted">{{ item.value }}</dd>
            </div>
          </dl>
        </section>

        <section v-if="merged.totalTokens > 0" class="max-w-2xl">
          <UsageShareBar
            :label="showing === 'tokens' ? 'Tokens by type' : 'Cost by type'"
            :segments="segments" :format="showing === 'tokens' ? formatTokens : formatUsd"
          />
        </section>

        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between gap-3">
            <h2 class="text-lg font-semibold">Breakdown</h2>
            <div class="inline-flex rounded-md border border-default p-0.5" role="group" aria-label="Usage breakdown">
              <button type="button" :class="toggle" :aria-pressed="breakdown === 'model'" @click="breakdown = 'model'">Model</button>
              <button type="button" :class="toggle" :aria-pressed="breakdown === 'time'" @click="breakdown = 'time'">Day</button>
            </div>
          </div>

          <table v-if="breakdown === 'model'" class="w-full text-sm">
            <thead>
              <tr class="border-b border-default text-right text-xs text-muted">
                <th class="py-2 pr-3 pl-2 text-left font-normal">#</th>
                <th class="w-full py-2 text-left font-normal">Model</th>
                <th class="py-2 pl-6 font-normal">Cost</th>
                <th class="hidden py-2 pl-6 font-normal sm:table-cell">Share</th>
                <th class="py-2 pr-2 pl-6 font-normal">Tokens</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!sortedModels.length"><td colspan="5" class="py-6 text-center text-muted">No activity in this window.</td></tr>
              <tr v-for="(m, index) in sortedModels" :key="`${m.provider}:${m.model}`" class="relative border-b border-default text-right whitespace-nowrap tabular-nums text-muted transition-colors hover:bg-elevated has-focus-visible:bg-elevated">
                <td class="py-2.5 pr-3 pl-2 text-left text-xs">{{ index + 1 }}</td>
                <td class="py-2.5 text-left whitespace-normal">
                  <button type="button" class="flex items-center gap-2 text-left wrap-anywhere text-highlighted outline-none after:absolute after:inset-0" @click="selected = `${m.provider}:${m.model}`">
                    <UiIcon :name="PROVIDERS[m.provider].icon" class="size-3.5" />{{ m.model }}
                  </button>
                  <div v-if="(showing === 'tokens' ? m.totalTokens : m.costUsd) > 0 && peak > 0" aria-hidden="true" class="mt-1.5 h-0.5 max-w-48">
                    <div class="h-full rounded-full" :style="{ width: `max(0.5rem, ${((showing === 'tokens' ? m.totalTokens : m.costUsd) / peak) * 100}%)`, backgroundColor: PROVIDERS[m.provider].color }" />
                  </div>
                </td>
                <td class="py-2.5 pl-6 text-highlighted"><span v-if="!m.priced" class="text-muted">Unpriced</span><template v-else>{{ formatUsd(m.costUsd) }}</template></td>
                <td class="hidden py-2.5 pl-6 sm:table-cell">{{ modelShare(m) === null ? "" : formatShare(modelShare(m)!) }}</td>
                <td class="py-2.5 pr-2 pl-6">{{ formatTokens(m.totalTokens) }}</td>
              </tr>
            </tbody>
          </table>

          <div v-else class="overflow-x-auto" role="region" aria-label="Usage breakdown by time" tabindex="0">
            <table class="w-full text-sm whitespace-nowrap">
              <colgroup><col class="w-2/5"></colgroup>
              <thead>
                <tr class="border-b border-default text-left text-xs text-muted">
                  <th class="py-2 pl-2 font-normal">Day</th>
                  <th v-for="p in providers" :key="p" class="py-2 pl-4 text-right font-normal">{{ PROVIDERS[p].label }}</th>
                  <th class="py-2 pl-4 text-right font-normal">Total</th>
                  <th class="py-2 pr-2 pl-4 text-right font-normal">Tokens</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!merged.totalTokens"><td :colspan="providers.length + 3" class="py-6 text-center text-muted">No activity in this window.</td></tr>
                <tr v-for="period in merged.totalTokens ? periods : []" :key="period.day" class="border-b border-default transition-colors hover:bg-elevated">
                  <td class="py-2 pl-2 text-highlighted">{{ shortDay(period.day) }}</td>
                  <td v-for="p in providers" :key="p" class="py-2 pl-4 text-right tabular-nums text-muted">{{ formatUsd(period.byProvider[p]?.costUsd ?? 0) }}</td>
                  <td class="py-2 pl-4 text-right tabular-nums text-highlighted">{{ formatUsd(period.costUsd) }}</td>
                  <td class="py-2 pr-2 pl-4 text-right tabular-nums text-muted">{{ formatTokens(period.totalTokens) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <UsageActivity v-if="!activity.empty" :summary="activity" />
      </template>
    </template>

    <UsageSharing v-if="showAgents && (rows || failed)" :workspace="workspace" :open="!hasRows && !!rows" @refresh="emit('refresh')" />

    <UsagePrices v-model:open="pricesOpen" v-model:prices="prices" :models="merged.models" :focus="priceFocus" />
    <UiModal :open="!!selectedModel" :title="selectedModel?.model ?? 'Model'" :description="selectedModel ? PROVIDERS[selectedModel.provider].label : ''" @update:open="selected = undefined">
      <template #body>
        <dl v-if="selectedModel" class="grid grid-cols-2 gap-x-6 gap-y-4 text-sm">
          <div v-for="[label, value] in ([
            ['Cost', selectedModel.priced ? formatUsd(selectedModel.costUsd) : 'Unpriced'],
            ['Processed tokens', formatTokens(selectedModel.totalTokens)],
            ['Input', formatTokens(selectedModel.tokens.input)],
            ['Cache read', formatTokens(selectedModel.tokens.cacheRead)],
            ['Cache write', formatTokens(selectedModel.tokens.cacheWrite)],
            ['Output', formatTokens(selectedModel.tokens.output)],
            ['Cache hit rate', cacheHitRate(selectedModel) === null ? '–' : formatShare(cacheHitRate(selectedModel)!)],
            ['Cost per million tokens', perMillion(selectedModel)],
            ['Messages', selectedModel.messages.toLocaleString('en')],
          ] as const)" :key="label" class="flex flex-col gap-0.5">
            <dt class="text-xs text-muted">{{ label }}</dt>
            <dd class="font-medium tabular-nums text-highlighted">{{ value }}</dd>
          </div>
        </dl>
      </template>
      <template #footer><UiButton v-if="selectedModel" variant="outline" label="Set price" icon="i-lucide-sliders-horizontal" @click="setPrice(selectedModel.model)" /></template>
    </UiModal>
  </div>
</template>
