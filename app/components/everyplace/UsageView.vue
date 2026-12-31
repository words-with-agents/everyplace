<script setup lang="ts">
// The page started from T3 Code's usage page (https://github.com/pingdotgg/t3code, MIT License,
// Copyright (c) 2025 T3 Tools Inc.).
import { onScopeDispose } from "vue"
import { useEventListener, useLocalStorage } from "@vueuse/core"
import { dailyTokens, formatShare, formatTokens, formatUsd, mergeUsage, mergeUsageByMachine, previousUsage, PROVIDER_ORDER, PROVIDERS } from "../../../shared/usage-cost"
import type { ModelPrice, ModelTotals, TokenTotals, UsageGroup, UsageProvider } from "../../../shared/usage-cost"
import { hasUsageRows, machineIds, summarize, usageRanges, utcDay } from "../../../shared/usage-view"
import type { UsageRange, UsageRow, UsageSnapshot, UsageSource } from "../../../shared/usage-view"
import type { WorkspaceDetail } from "../../../shared/workspace"
import { computerColors, distinctColors } from "../../utils/computer"
import CopyPrompt from "./CopyPrompt.vue"
import LoadError from "./LoadError.vue"
import PageHeader from "./PageHeader.vue"
import UsageBars from "./UsageBars.vue"
import UsageTrend from "./UsageTrend.vue"

const FleetJobs = defineAsyncComponent(() => import("./FleetJobs.vue"))
const UsageActivity = defineAsyncComponent(() => import("./UsageActivity.vue"))
const UsageLimitations = defineAsyncComponent(() => import("./UsageLimitations.vue"))
const UsagePrices = defineAsyncComponent(() => import("./UsagePrices.vue"))
const UsageQuota = defineAsyncComponent(() => import("./UsageQuota.vue"))
const UsageSharing = defineAsyncComponent(() => import("./UsageSharing.vue"))
const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const preferences = useLocalStorage("everyplace:usage", { range: 30 as UsageRange, hidden: [] as UsageProvider[], prices: {} as Record<string, ModelPrice> })
const { data: session } = useEveryplaceSession()
const canSeeLimits = computed(() => session.value?.user?.views.includes("teleproxy"))
const now = useClock(60_000)
const todayMs = computed(() => Date.parse(utcDay(now.value.getTime())))
const usage = shallowRef<UsageSource>()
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
const pricesOpen = ref(false)
const priceFocus = ref<string>()
const selected = ref<string>()
const limitsKey = ref(0)

async function load() {
  loading.value = true
  failed.value = false
  limitsKey.value++
  try {
    const data = await $fetch<{ rows?: UsageRow[]; snapshots?: UsageSnapshot[] }>(`/api/workspaces/${props.workspace.id}/usage`, {
      query: { format: "snapshots" },
    })
    const loaded: UsageSource = data.snapshots ?? data.rows ?? []
    usage.value = loaded
    if (removedId.value && !machineIds(loaded).includes(removedId.value)) removedId.value = ""
  } catch {
    failed.value = true
  } finally {
    loading.value = false
  }
}
onMounted(load)

const range = computed({ get: () => preferences.value.range, set: (days) => { preferences.value.range = days } })
const prices = computed({ get: () => preferences.value.prices, set: (value) => { preferences.value.prices = value } })
const hidden = computed(() => preferences.value.hidden)
const jobs = useComputerJobs(() => props.workspace.machines.map(m => m.id), { poll: false })
const hasJobs = computed(() => jobs.reports.value.length > 0)
type Tab = "agents" | "tools" | "jobs" | "limitations"
const tab = ref<Tab>("agents")
const showsUsage = computed(() => tab.value === "agents" || tab.value === "tools")
watch(hasJobs, enabled => { if (!enabled && tab.value === "jobs") tab.value = "agents" })
const tabs = computed<{ value: Tab; label: string }[]>(() => [
  { value: "agents", label: "Agents" }, { value: "tools", label: "Tools" },
  ...(hasJobs.value ? [{ value: "jobs" as const, label: "Jobs" }] : []), { value: "limitations", label: "Limitations" },
])
const hasRows = computed(() => hasUsageRows(usage.value ?? []))
const machines = computed(() => machineIds(usage.value ?? []).map((id) => {
  const machine = props.workspace.machines.find(m => m.id === id)
  return { id, name: machine?.name ?? "Removed computer", icon: machine?.icon ?? null }
}))
// Computers that were removed come last, so the others keep the color they have everywhere else.
const colors = computed(() => computerColors([...props.workspace.machines, ...machines.value.filter(({ id }) => !props.workspace.machines.some(m => m.id === id))]))
const usageOptions = computed(() => ({ range: range.value, machineId: machineId.value || undefined, now: todayMs.value, hidden: hidden.value }))
const priceOptions = computed(() => ({ ...usageOptions.value, prices: prices.value }))
const merged = computed(() => mergeUsage(usage.value ?? [], priceOptions.value))
const activity = computed(() => summarize(usage.value ?? [], usageOptions.value))
const selectedModel = computed(() => merged.value.models.find(m => `${m.provider}:${m.model}` === selected.value))
const sessions = (count: number) => `${count.toLocaleString("en")} ${count === 1 ? "session" : "sessions"}`

const previous = computed(() => usage.value ? previousUsage(usage.value, priceOptions.value) : undefined)
function change(current: number, before: number | undefined, format: (value: number) => string) {
  if (!before) return undefined
  const ratio = (current - before) / before
  return { up: ratio >= 0, text: formatShare(Math.abs(ratio), 0), tip: `${format(before)} in the ${range.value} days before` }
}
const stats = computed(() => {
  const m = merged.value
  const before = previous.value
  const unpriced = m.unpricedShare > 0 ? ` Excludes ${formatShare(m.unpricedShare)} unpriced tokens.` : ""
  return [
    { label: "Tokens", value: formatTokens(m.totalTokens), change: change(m.totalTokens, before?.totalTokens, formatTokens) },
    { label: "API estimate", value: formatUsd(m.costUsd), change: change(m.costUsd, before?.costUsd, formatUsd), tip: `At API prices. Cache reads saved ${formatUsd(m.cacheSavingsUsd)}.${unpriced}` },
    { label: "Sessions", value: m.sessions.toLocaleString("en"), change: change(m.sessions, before?.sessions, sessions) },
  ]
})

const periodsWithKeys = usageRanges.map((days, index) => ({ days, key: String(index + 2) }))
const ignoreShortcut = (event: KeyboardEvent) => !showsUsage.value || !hasRows.value || event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.metaKey
useEventListener("keydown", (event: KeyboardEvent) => {
  if (ignoreShortcut(event) || !event.ctrlKey || !event.shiftKey) return
  if (document.querySelector('[role="dialog"], [role="menu"]')) return
  if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches("input, textarea, select"))) return
  const period = periodsWithKeys.find(option => event.code === `Digit${option.key}`)
  if (!period) return
  range.value = period.days
  event.preventDefault()
})

const computerLabel = computed(() => (!machineId.value ? "All computers" : props.workspace.machines.find(m => m.id === machineId.value)?.name ?? "Removed computer"))
const filterLabel = computed(() => {
  if (tab.value === "tools") return computerLabel.value
  const visible = PROVIDER_ORDER.filter(p => !hidden.value.includes(p))
  const providers = visible.length === PROVIDER_ORDER.length ? "" : visible.length === 0 ? "No providers" : visible.length === 1 ? PROVIDERS[visible[0]!].label : `${visible.length} providers`
  return [computerLabel.value, providers].filter(Boolean).join(" · ")
})
const computerItems = computed(() => [
  [{ label: "All computers", type: "checkbox" as const, checked: !machineId.value, onUpdateChecked: () => selectComputer("") }],
  machines.value.map(m => ({ label: m.name, type: "checkbox" as const, checked: machineId.value === m.id, onUpdateChecked: () => selectComputer(m.id) })),
])
// Shared tool counts combine providers.
const filterItems = computed(() => tab.value === "tools" ? computerItems.value : [
  ...computerItems.value,
  [{ label: "All providers", type: "checkbox" as const, checked: !hidden.value.length, onUpdateChecked: (on: boolean) => { preferences.value.hidden = on ? [] : [...PROVIDER_ORDER] } }],
  PROVIDER_ORDER.map(p => ({
    label: PROVIDERS[p].label, icon: PROVIDERS[p].icon, type: "checkbox" as const, checked: !hidden.value.includes(p),
    onUpdateChecked: (on: boolean) => { preferences.value.hidden = PROVIDER_ORDER.filter(e => (e === p ? !on : hidden.value.includes(e))) },
  })),
  [{ label: "Model prices", icon: "i-lucide-sliders-horizontal", onSelect: () => { priceFocus.value = undefined; pricesOpen.value = true } }],
])

// Where the tokens go, one row per model, provider, computer or token type.
const group = ref<UsageGroup>("model")
const groups = [{ value: "model", label: "Model" }, { value: "provider", label: "Provider" }, { value: "computer", label: "Computer" }, { value: "type", label: "Type" }] as const
interface Slice { key: string; label: string; tokens: number; cost: number | null; icon?: string; note?: string; pressed?: boolean; open?: () => void }
const types: [keyof TokenTotals, string][] = [["input", "Uncached input"], ["cacheRead", "Cache read"], ["cacheWrite", "Cache write"], ["output", "Output"]]
const modelSlice = (m: ModelTotals): Slice => ({
  key: `${m.provider}:${m.model}`, label: m.model, icon: PROVIDERS[m.provider].icon, tokens: m.totalTokens, cost: m.priced ? m.costUsd : null,
  open: () => { selected.value = `${m.provider}:${m.model}` },
})
const slices = computed<Slice[]>(() => {
  const m = merged.value
  if (group.value === "provider") return m.providers.map(p => ({ key: p.provider, label: PROVIDERS[p.provider].label, icon: PROVIDERS[p.provider].icon, tokens: p.totalTokens, cost: p.costUsd, note: sessions(p.sessions) }))
  if (group.value === "type") return types.map(([field, label]) => ({ key: field, label, tokens: m.tokens[field], cost: m.categoryCost[field] }))
  if (group.value === "computer") {
    const byMachine = mergeUsageByMachine(usage.value ?? [], priceOptions.value)
    return machines.value.map((c) => {
      const own = byMachine.get(c.id)
      return {
        key: c.id, label: c.name, tokens: own?.totalTokens ?? 0, cost: own?.costUsd ?? 0, note: sessions(own?.sessions ?? 0),
        pressed: machineId.value === c.id, open: () => selectComputer(machineId.value === c.id ? "" : c.id),
      }
    }).sort((a, b) => b.tokens - a.tokens)
  }
  return m.models.toSorted((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd).map(modelSlice)
})
const slicesTotal = computed(() => slices.value.reduce((sum, s) => sum + s.tokens, 0))

// The chart stacks the same rows the list shows. Small ones share the last part.
const PARTS = 6
const history = computed(() => dailyTokens(usage.value ?? [], "model", { range: 90, now: todayMs.value }))
const modelColors = computed(() => {
  const totals = [...history.value].map(([key, tokens]) => ({ key, total: tokens.reduce((a, b) => a + b, 0) }))
  return distinctColors(totals.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key)).map(model => model.key))
})
const typeColors = distinctColors(types.map(([field]) => field))
const EMPTY_NUMBERS: number[] = []
const trends = computed(() => {
  const opts = usageOptions.value
  if (group.value === "model" && !opts.machineId && !opts.hidden.length) {
    const full = history.value
    if (opts.range === 90) return full
    const start = 90 - opts.range
    const sliced = new Map<string, number[]>()
    for (const [key, values] of full) {
      const tail = values.slice(start)
      if (tail.some(v => v > 0)) sliced.set(key, tail)
    }
    return sliced
  }
  return dailyTokens(usage.value ?? [], group.value, { ...opts, machineId: group.value === "computer" ? undefined : opts.machineId })
})
const colorOf = (key: string) => group.value === "computer" ? colors.value.get(key)
  : group.value === "provider" ? PROVIDERS[key as UsageProvider].color
    : (group.value === "type" ? typeColors : modelColors.value).get(key)
const charted = computed(() => slices.value.filter(s => trends.value.has(s.key) && (group.value !== "computer" || !machineId.value || s.key === machineId.value)))
const combined = computed(() => new Set(charted.value.length > PARTS ? charted.value.slice(PARTS - 1).map(s => s.key) : []))
const listed = computed(() => slices.value.map((s) => {
  const trend = trends.value.get(s.key) ?? EMPTY_NUMBERS
  return {
    ...s,
    color: combined.value.has(s.key) ? "var(--ui-text-dimmed)" : colorOf(s.key),
    trend,
    sparkline: trend.length > 1 ? trend.slice(0, -1) : EMPTY_NUMBERS,
  }
}))
const parts = computed(() => {
  const keys = new Set(charted.value.map(s => s.key))
  const shown = listed.value.filter(s => keys.has(s.key)).map(({ key, label, color, trend }) => ({ key, label, color, tokens: trend }))
  const rest = shown.filter(s => combined.value.has(s.key))
  if (!rest.length) return shown
  return [
    ...shown.filter(s => !combined.value.has(s.key)),
    { key: "rest", label: `${rest.length} more`, color: rest[0]!.color, tokens: merged.value.days.map((_, i) => rest.reduce((sum, s) => sum + s.tokens[i]!, 0)) },
  ]
})

const cacheHitRate = (m: ModelTotals) => { const input = m.tokens.input + m.tokens.cacheRead + m.tokens.cacheWrite; return input ? m.tokens.cacheRead / input : null }
const perMillion = (m: ModelTotals) => (m.priced && m.totalTokens ? formatUsd((m.costUsd / m.totalTokens) * 1_000_000) : "–")
const setPrice = (model: string) => { selected.value = undefined; priceFocus.value = model; pricesOpen.value = true }

let filterMenuPromise: Promise<unknown> | undefined
let usageUnmounted = false
const filterMenuMounted = ref(false)
let filterMenuOpening = false
function preloadFilterMenu() {
  if (import.meta.server) return Promise.resolve()
  if (!filterMenuPromise) {
    filterMenuPromise = import("../ui/DropdownMenu.vue").catch((err) => {
      filterMenuPromise = undefined
      throw err
    })
  }
  return filterMenuPromise
}
function openFilterMenu() {
  if (filterMenuMounted.value || filterMenuOpening) return
  filterMenuOpening = true
  void preloadFilterMenu().then(() => {
    filterMenuOpening = false
    if (!usageUnmounted) filterMenuMounted.value = true
  }, () => {
    filterMenuOpening = false
  })
}
function onFilterMenuKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" && event.key !== " " && event.key !== "ArrowDown") return
  event.preventDefault()
  openFilterMenu()
}
onScopeDispose(() => { usageUnmounted = true })
</script>

<template>
  <div class="flex min-w-0 flex-col gap-8">
    <PageHeader title="Usage">
      <template v-if="showsUsage" #default>
        <CopyPrompt action="usage" :workspace="workspace" />
        <UiButton v-if="!failed" icon="i-lucide-refresh-cw" size="sm" variant="ghost" aria-label="Refresh usage" :loading="loading" @click="load" />
      </template>
    </PageHeader>

    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="everyplace-segment" role="group" aria-label="Usage type">
        <button v-for="t in tabs" :key="t.value" type="button" :aria-pressed="tab === t.value" @click="tab = t.value">{{ t.label }}</button>
      </div>
      <div v-if="showsUsage && (hasRows || (!usage && !failed))" :inert="!usage" class="flex flex-wrap items-center gap-2">
        <LazyUiDropdownMenu v-if="filterMenuMounted" :default-open="true" v-slot="{ trigger }" :items="filterItems" :content="{ align: 'end' }">
          <button v-bind="trigger" type="button" class="inline-flex min-h-9 min-w-0 items-center gap-1.5 rounded-full px-3 text-sm text-muted hover:bg-elevated hover:text-highlighted">
            <UiIcon name="i-lucide-list-filter" class="shrink-0" /><span class="truncate">{{ filterLabel }}</span>
          </button>
        </LazyUiDropdownMenu>
        <button
          v-else
          type="button"
          aria-haspopup="menu"
          aria-expanded="false"
          class="inline-flex min-h-9 min-w-0 items-center gap-1.5 rounded-full px-3 text-sm text-muted hover:bg-elevated hover:text-highlighted"
          @pointerenter="preloadFilterMenu()"
          @focus="preloadFilterMenu()"
          @click="openFilterMenu()"
          @keydown="onFilterMenuKeydown"
        >
          <UiIcon name="i-lucide-list-filter" class="shrink-0" /><span class="truncate">{{ filterLabel }}</span>
        </button>
        <div class="everyplace-segment" role="group" aria-label="Usage period">
          <button v-for="{ days, key } in periodsWithKeys" :key="days" :title="`${days} days (Ctrl + Shift + ${key})`" :aria-keyshortcuts="`Control+Shift+${key}`" type="button" :aria-pressed="range === days" @click="range = days">{{ days }} days</button>
        </div>
      </div>
    </div>

    <UsageLimitations v-if="tab === 'limitations'" :workspace="workspace" />
    <FleetJobs v-else-if="tab === 'jobs'" :workspace="workspace" analytics />

    <template v-else>
      <LoadError v-if="failed" title="Usage unavailable" label="Retry usage" :description="usage ? 'Showing the last loaded data.' : undefined" :loading="loading" @retry="load" />

      <div v-if="!usage && !failed" class="flex flex-col gap-8" aria-busy="true" aria-label="Loading usage">
        <div class="grid grid-cols-3 gap-4">
          <div v-for="i in 3" :key="i" class="flex flex-col gap-1"><UiSkeleton class="h-5 w-20" /><UiSkeleton class="h-9 w-28" /></div>
        </div>
        <UiSkeleton class="h-52 w-full" />
        <UiSkeleton class="h-32 w-full" />
      </div>

      <p v-else-if="usage && !hasRows" class="max-w-[60ch] text-sm text-muted">No usage shared yet. Share it with the commands below. Only daily totals leave your computer.</p>

      <template v-else-if="hasRows && tab === 'tools'">
        <UsageActivity v-if="!activity.empty" :summary="activity" />
        <p v-else role="status" class="text-sm text-muted">No tool activity in this period{{ machineId ? " on this computer" : "" }}.</p>
      </template>

      <template v-else-if="hasRows">
        <p v-if="merged.empty" role="status" class="text-sm text-muted">No agent usage in this period{{ machineId ? " on this computer" : "" }}.</p>
        <template v-else>
          <dl class="grid grid-cols-2 gap-x-4 gap-y-5 sm:grid-cols-3">
            <div v-for="stat in stats" :key="stat.label" class="flex flex-col items-start gap-1">
              <dt class="text-sm text-muted">
                <UiTooltip v-if="stat.tip" v-slot="{ trigger }" :text="stat.tip">
                  <span v-bind="trigger" tabindex="0" :aria-label="stat.label" class="cursor-help underline decoration-dotted underline-offset-4">{{ stat.label }}</span>
                </UiTooltip>
                <template v-else>{{ stat.label }}</template>
              </dt>
              <dd class="text-3xl font-semibold tracking-tight tabular-nums text-highlighted">{{ stat.value }}</dd>
              <dd v-if="stat.change">
                <UiTooltip v-slot="{ trigger }" :text="stat.change.tip">
                  <span v-bind="trigger" tabindex="0" :aria-label="`${stat.change.up ? 'Up' : 'Down'} ${stat.change.text}`" class="inline-flex items-center gap-1 text-xs tabular-nums [--icon-size:1em]">
                    <UiIcon :name="stat.change.up ? 'i-lucide-arrow-up-right' : 'i-lucide-arrow-down-right'" />{{ stat.change.text }}
                  </span>
                </UiTooltip>
              </dd>
            </div>
          </dl>

          <section class="flex flex-col gap-3" aria-labelledby="usage-days">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <h2 id="usage-days" class="text-lg font-semibold">Tokens per day</h2>
              <div class="everyplace-segment" role="group" aria-label="Group by">
                <button v-for="g in groups" :key="g.value" type="button" :aria-pressed="group === g.value" @click="group = g.value">{{ g.label }}</button>
              </div>
            </div>
            <UsageBars :days="merged.days" :parts="parts" />
            <ul class="mt-3 divide-y divide-default">
              <li v-for="s in listed" :key="s.key">
                <component
                  :is="s.open ? 'button' : 'div'" :type="s.open ? 'button' : undefined" :aria-pressed="s.pressed" :aria-haspopup="group === 'model' ? 'dialog' : undefined"
                  class="grid w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-4 gap-y-1.5 py-2.5 text-left text-sm tabular-nums sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_3rem_4.5rem_6rem]"
                  :class="s.open && 'hover:bg-elevated aria-pressed:bg-elevated'" @click="s.open?.()"
                >
                  <span class="flex min-w-0 items-center gap-2 text-highlighted">
                    <UiIcon v-if="s.icon" :name="s.icon" class="size-3.5 shrink-0" />
                    <span aria-hidden="true" class="size-2 shrink-0 rounded-full" :style="{ background: s.color }" />
                    <span class="truncate">{{ s.label }}</span>
                    <span v-if="s.note" class="shrink-0 text-xs text-muted">{{ s.note }}</span>
                  </span>
                  <UsageTrend :tokens="s.sparkline" :color="s.color" class="col-span-full row-start-2 h-4 w-full sm:col-span-1 sm:row-start-auto" />
                  <span class="text-right text-muted max-sm:sr-only">{{ formatShare(slicesTotal ? s.tokens / slicesTotal : 0, 0) }}</span>
                  <span class="text-right text-highlighted">{{ formatTokens(s.tokens) }}<span class="sr-only"> tokens</span></span>
                  <span class="text-right text-muted">{{ s.cost === null ? "Unpriced" : formatUsd(s.cost) }}</span>
                </component>
              </li>
            </ul>
          </section>
        </template>
        <UsageQuota v-if="canSeeLimits" :workspace="workspace" :hidden="hidden" :refresh-key="limitsKey" />
      </template>

      <UsageSharing v-if="(tab === 'agents' || (usage && !hasRows)) && (usage || failed)" :workspace="workspace" :open="!hasRows && !!usage" @refresh="emit('refresh')" />
    </template>

    <UsagePrices v-if="pricesOpen" v-model:open="pricesOpen" v-model:prices="prices" :models="merged.models" :focus="priceFocus" />
    <LazyUiModal v-if="selectedModel" :open="!!selectedModel" :title="selectedModel.model" :description="PROVIDERS[selectedModel.provider].label" @update:open="selected = undefined">
      <template #body>
        <dl class="grid grid-cols-2 gap-x-6 gap-y-4 text-sm">
          <div v-for="[label, value] in ([
            ['Cost', selectedModel.priced ? formatUsd(selectedModel.costUsd) : 'Unpriced'],
            ['Processed tokens', formatTokens(selectedModel.totalTokens)],
            ['Share of tokens', formatShare(selectedModel.tokenShare)],
            ['Share of cost', selectedModel.priced ? formatShare(selectedModel.costShare) : '–'],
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
      <template #footer><UiButton variant="outline" label="Set price" icon="i-lucide-sliders-horizontal" @click="setPrice(selectedModel.model)" /></template>
    </LazyUiModal>
  </div>
</template>
