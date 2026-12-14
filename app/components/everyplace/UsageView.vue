<script setup lang="ts">
// The page follows T3 Code's usage page (https://github.com/pingdotgg/t3code, MIT License,
// Copyright (c) 2025 T3 Tools Inc.): header filters, headline figure, provider list, chart,
// totals, share bars and the model breakdown.
import { useLocalStorage } from "@vueuse/core"
import { formatShare, formatTokens, formatUsd, mergeUsage, PROVIDER_ORDER, PROVIDERS } from "../../../shared/usage-cost"
import type { ModelPrice, ModelTotals, UsageProvider } from "../../../shared/usage-cost"
import { machineIds, shortDay, summarize } from "../../../shared/usage-view"
import type { UsageRange, UsageRow } from "../../../shared/usage-view"
import type { WorkspaceDetail } from "../Workspace.vue"
import CopyPrompt from "./CopyPrompt.vue"
import PageHeader from "./PageHeader.vue"
import UsageActivity from "./UsageActivity.vue"
import UsageChart from "./UsageChart.vue"
import UsagePrices from "./UsagePrices.vue"
import UsageShareBar from "./UsageShareBar.vue"
import UsageSharing from "./UsageSharing.vue"

const UsageLimits = defineAsyncComponent(() => import("./UsageLimits.vue"))
type Metric = "cost" | "tokens" | "limits"
const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const preferences = useLocalStorage("everyplace:usage", { range: 30 as UsageRange, metric: "cost" as Metric, hidden: [] as UsageProvider[], prices: {} as Record<string, ModelPrice> })
const { data: session } = useEveryplaceSession()
const canSeeLimits = computed(() => session.value?.user?.views.includes("teleproxy"))
const now = useClock(60_000)
const rows = ref<UsageRow[]>()
const failed = ref(false)
const loading = ref(false)
const machineId = ref("")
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
    if (!data.rows.some(row => row.machineId === machineId.value)) machineId.value = ""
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
const hasRows = computed(() => !!rows.value?.length)
const machines = computed(() => machineIds(rows.value ?? []).map(id => ({ id, name: props.workspace.machines.find(m => m.id === id)?.name ?? "Removed computer" })))
const options = computed(() => ({ range: range.value, machineId: machineId.value || undefined, now: now.value.getTime() }))
const merged = computed(() => mergeUsage(rows.value ?? [], { ...options.value, hidden: hidden.value, prices: prices.value }))
const activity = computed(() => summarize(rows.value ?? [], options.value))
const showing = computed<"cost" | "tokens">(() => (metric.value === "tokens" ? "tokens" : "cost"))
const providers = computed(() => merged.value.providers.map(p => p.provider))
const peak = computed(() => Math.max(0, ...merged.value.models.map(m => (showing.value === "tokens" ? m.totalTokens : m.costUsd))))
const periods = computed(() => merged.value.days.toReversed())
const selectedModel = computed(() => merged.value.models.find(m => `${m.provider}:${m.model}` === selected.value))
const sessions = (count: number) => `${count.toLocaleString("en")} ${count === 1 ? "session" : "sessions"}`

const periodOptions = [{ days: 7, label: "7 days" }, { days: 30, label: "30 days" }] as const
const metricOptions = computed<{ value: Metric; label: string }[]>(() => [{ value: "cost", label: "Cost" }, { value: "tokens", label: "Tokens" }, ...(canSeeLimits.value ? [{ value: "limits" as const, label: "Limits" }] : [])])
const computerLabel = computed(() => (!machineId.value ? "All computers" : machines.value.find(m => m.id === machineId.value)?.name ?? "All computers"))
const providerLabel = computed(() => {
  const visible = PROVIDER_ORDER.filter(p => !hidden.value.includes(p))
  return visible.length === PROVIDER_ORDER.length ? "All providers" : visible.length === 0 ? "No providers" : visible.length === 1 ? PROVIDERS[visible[0]!].label : `${visible.length} providers`
})
const computerItems = computed(() => [
  [{ label: "All computers", type: "checkbox" as const, checked: !machineId.value, onUpdateChecked: () => { machineId.value = "" } }],
  machines.value.map(m => ({ label: m.name, type: "checkbox" as const, checked: machineId.value === m.id, onUpdateChecked: () => { machineId.value = m.id } })),
  [{ label: "Model prices", icon: "i-lucide-sliders-horizontal", onSelect: () => { priceFocus.value = undefined; pricesOpen.value = true } }],
])
const providerItems = computed(() => [
  [{ label: "All providers", type: "checkbox" as const, checked: !hidden.value.length, onUpdateChecked: (on: boolean) => { preferences.value.hidden = on ? [] : [...PROVIDER_ORDER] } }],
  PROVIDER_ORDER.map(p => ({
    label: PROVIDERS[p].label, icon: PROVIDERS[p].icon, type: "checkbox" as const, checked: !hidden.value.includes(p),
    onUpdateChecked: (on: boolean) => { preferences.value.hidden = PROVIDER_ORDER.filter(e => (e === p ? !on : hidden.value.includes(e))) },
  })),
])

const ink = (percent: number) => `color-mix(in oklab, var(--ui-text-highlighted) ${percent}%, var(--ui-bg))`
const tokenSegments = computed(() => [
  { label: "Input", value: merged.value.tokens.input, color: ink(60) },
  { label: "Cache read", value: merged.value.tokens.cacheRead, color: ink(30) },
  { label: "Cache write", value: merged.value.tokens.cacheWrite, color: ink(72) },
  { label: "Output", value: merged.value.tokens.output, color: ink(100) },
])
const costSegments = computed(() => [
  { label: "Input", value: merged.value.categoryCost.input, color: ink(60) },
  { label: "Cache read", value: merged.value.categoryCost.cacheRead, color: ink(30) },
  { label: "Cache write", value: merged.value.categoryCost.cacheWrite, color: ink(72) },
  { label: "Output", value: merged.value.categoryCost.output, color: ink(100) },
])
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
const intro = { icon: "i-mingcute-chart-line-line", text: "See what your agents spend in tokens and cost, and which skills and MCP tools they use. Only daily totals leave your computer." }
const toggle = "rounded px-2.5 py-1 text-sm text-muted aria-pressed:bg-elevated aria-pressed:text-highlighted"
</script>

<template>
  <div class="flex flex-col gap-6" :class="!hasRows && !failed && rows ? 'my-auto py-8' : 'max-w-5xl'">
    <PageHeader v-if="!hasRows && !failed && rows" title="Usage" :intro="intro" />
    <header v-else class="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-default pb-2">
      <nav aria-label="Usage breadcrumb" class="flex min-w-0 items-center gap-2 text-sm text-muted">
        <h1 tabindex="-1" class="font-medium text-highlighted">Usage</h1>
        <template v-if="hasRows">
          <UiIcon name="i-lucide-chevron-right" class="size-3.5 opacity-60" aria-hidden="true" />
          <UiDropdownMenu :items="computerItems" :content="{ align: 'start' }">
            <button type="button" class="inline-flex min-w-0 items-center gap-1 hover:text-highlighted"><span class="truncate">{{ computerLabel }}</span><UiIcon name="i-lucide-chevron-down" class="size-3.5 opacity-60" /></button>
          </UiDropdownMenu>
          <UiIcon name="i-lucide-chevron-right" class="size-3.5 opacity-60" aria-hidden="true" />
          <UiDropdownMenu :items="providerItems" :content="{ align: 'start' }">
            <button type="button" class="inline-flex min-w-0 items-center gap-1 text-highlighted"><span class="truncate">{{ providerLabel }}</span><UiIcon name="i-lucide-chevron-down" class="size-3.5 opacity-60" /></button>
          </UiDropdownMenu>
        </template>
      </nav>
      <span v-if="hasRows && metric !== 'limits'" class="hidden truncate text-xs text-dimmed lg:block">{{ shortDay(merged.days[0]!.day) }} to {{ shortDay(merged.days.at(-1)!.day) }}</span>
      <div class="ms-auto flex flex-wrap items-center gap-2">
        <div v-if="hasRows && metric !== 'limits'" class="inline-flex rounded-md border border-default p-0.5" role="group" aria-label="Usage period">
          <button v-for="option in periodOptions" :key="option.days" type="button" :class="toggle" :aria-pressed="range === option.days" @click="range = option.days">{{ option.label }}</button>
        </div>
        <div v-if="hasRows" class="inline-flex rounded-md border border-default p-0.5" role="group" aria-label="Usage metric">
          <button v-for="option in metricOptions" :key="option.value" type="button" :class="toggle" :aria-pressed="metric === option.value" @click="metric = option.value">{{ option.label }}</button>
        </div>
        <CopyPrompt action="usage" :workspace="workspace" />
        <UiButton icon="i-lucide-refresh-cw" size="sm" variant="ghost" :aria-label="metric === 'limits' ? 'Refresh limits' : 'Refresh usage'" :loading="loading" @click="load" />
      </div>
    </header>

    <div v-if="failed" role="alert" class="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <span class="text-error">Couldn't load usage. {{ rows ? "Showing the last loaded data." : "Check your connection and try again." }}</span>
      <UiButton size="sm" variant="outline" label="Try again" :loading="loading" @click="load" />
    </div>

    <div v-if="!rows && !failed" class="flex flex-col gap-6" aria-busy="true" aria-label="Loading usage">
      <div class="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div class="flex flex-col gap-3"><UiSkeleton class="h-10 w-36" /><UiSkeleton class="h-4 w-32" /><UiSkeleton class="h-10 w-full" /><UiSkeleton class="h-10 w-full" /></div>
        <div class="flex flex-col gap-3"><UiSkeleton class="h-5 w-24" /><UiSkeleton class="h-56 w-full" /></div>
      </div>
      <UiSkeleton class="h-16 w-full" />
      <UiSkeleton class="h-44 w-full" />
    </div>

    <template v-else-if="hasRows">
      <UsageLimits v-if="metric === 'limits'" :workspace="workspace" :hidden="hidden" :refresh-key="limitsKey" />

      <p v-else-if="merged.empty && activity.empty" role="status" class="text-sm text-muted">No usage in this period{{ machineId ? " on this computer" : "" }}.</p>

      <template v-else>
        <section class="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
          <div class="flex min-w-0 flex-col gap-5">
            <div class="flex flex-col gap-1">
              <p class="text-4xl font-semibold tabular-nums text-highlighted">{{ showing === "cost" ? formatUsd(merged.costUsd) : formatTokens(merged.totalTokens) }}</p>
              <p class="inline-flex items-center gap-1 text-xs text-muted">
                <span>{{ sessions(merged.sessions) }}{{ showing === "cost" ? " · API estimate" : "" }}</span>
                <UiTooltip v-if="showing === 'cost' && merged.unpricedShare > 0" :text="`API estimate excludes ${formatShare(merged.unpricedShare)} unpriced records.`">
                  <button type="button" class="inline-flex" aria-label="Unpriced usage details"><UiIcon name="i-lucide-info" class="size-3" /></button>
                </UiTooltip>
              </p>
            </div>
            <div v-for="p in merged.providers" :key="p.provider" class="flex flex-col gap-1">
              <dl class="flex items-baseline justify-between gap-4">
                <dt class="flex min-w-0 items-center gap-2 text-sm text-highlighted">
                  <span aria-hidden="true" class="size-2 shrink-0 rounded-full" :style="{ backgroundColor: PROVIDERS[p.provider].color }" />
                  <UiIcon :name="PROVIDERS[p.provider].icon" class="size-4 shrink-0" />
                  <span class="flex min-w-0 items-baseline gap-1.5"><span class="truncate">{{ PROVIDERS[p.provider].label }}</span><span class="shrink-0 whitespace-nowrap text-[11px] text-muted tabular-nums">{{ sessions(p.sessions) }}</span></span>
                </dt>
                <dd class="shrink-0 text-sm font-medium tabular-nums text-highlighted">{{ showing === "cost" ? formatUsd(p.costUsd) : formatTokens(p.totalTokens) }}</dd>
              </dl>
              <p class="text-xs text-muted">{{ showing === "cost" ? `${formatShare(p.costShare)} of cost · ${formatTokens(p.totalTokens)} tokens` : `${formatShare(p.tokenShare)} of tokens · ${formatUsd(p.costUsd)}` }}</p>
            </div>
          </div>
          <div class="flex min-w-0 flex-col gap-3">
            <h2 class="text-sm font-medium text-highlighted">{{ showing === "tokens" ? "Daily processed tokens" : "Daily cost" }}</h2>
            <UsageChart :days="merged.days" :providers="providers" :metric="showing" />
          </div>
        </section>

        <section class="flex flex-col gap-2">
          <h2 class="text-sm font-medium text-highlighted">Totals</h2>
          <dl class="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
            <div v-for="item in totals" :key="item.label" class="flex min-w-0 flex-col gap-0.5">
              <dt class="text-xs text-muted">{{ item.label }}</dt>
              <dd class="text-base font-medium tabular-nums text-highlighted">{{ item.value }}</dd>
            </div>
          </dl>
        </section>

        <section v-if="merged.totalTokens > 0" class="grid gap-x-12 gap-y-8 lg:grid-cols-2">
          <UsageShareBar v-if="showing === 'tokens'" label="Tokens by type" :segments="tokenSegments" :format="formatTokens" />
          <UsageShareBar v-else label="Cost by type" :segments="costSegments" :format="formatUsd" />
        </section>

        <section class="flex flex-col gap-3">
          <div class="flex items-center justify-between gap-3">
            <h2 class="text-sm font-medium text-highlighted">Breakdown</h2>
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
              <tr v-for="(m, index) in sortedModels" :key="`${m.provider}:${m.model}`" class="relative border-b border-default/50 text-right whitespace-nowrap tabular-nums text-muted transition-colors hover:bg-elevated/50 has-focus-visible:bg-elevated/50">
                <td class="py-2.5 pr-3 pl-2 text-left text-xs">{{ index + 1 }}</td>
                <td class="py-2.5 text-left whitespace-normal">
                  <button type="button" class="flex items-center gap-2 text-left text-highlighted outline-none after:absolute after:inset-0" @click="selected = `${m.provider}:${m.model}`">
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
                <tr v-for="period in merged.totalTokens ? periods : []" :key="period.day" class="border-b border-default/50 transition-colors hover:bg-elevated/50">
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

    <UsageSharing :workspace="workspace" :open="!hasRows && !!rows" @refresh="emit('refresh')" />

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
