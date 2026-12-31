<script lang="ts">
const FORECAST_BUCKET_MS = 300_000
const MINUTE_MS = 60_000
const TIME_FORMAT = new Intl.DateTimeFormat("en", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
const DATE_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" })
const COMPACT_STYLE = { height: "12rem" }
const FULL_STYLE = { height: "16rem" }
const percent = (value: number) => `${Math.round(value)}%`
const formatTime = (x: number) => TIME_FORMAT.format(x)
</script>

<script setup lang="ts">
import { LineChart } from "vite-hub/ui"
import { remainingTime, type ProxyAccount } from "../../../shared/teleproxy-quota"
import { providers, quotaColor, quotaForecast, quotaOutlook, quotaPast, weeklyQuota, type Limit } from "../../utils/quota-window"

const props = defineProps<{ accounts: ProxyAccount[]; now: number; compact?: boolean; primary?: string | null }>()
defineEmits<{ select: [id: string] }>()
const { rows } = useTeleproxyHistory(computed(() => props.primary), ref(7), ref(), { events: false })

const forecastNow = computed(() => Math.floor(props.now / FORECAST_BUCKET_MS) * FORECAST_BUCKET_MS)
const minuteNow = computed(() => Math.floor(props.now / MINUTE_MS) * MINUTE_MS)
const localDay = computed(() => {
  const at = new Date(forecastNow.value)
  at.setHours(0, 0, 0, 0)
  return at.getTime()
})
const ticks = computed(() => [-6, -4, -2, 2, 4, 6].map((offset) => {
  const at = new Date(localDay.value)
  at.setDate(at.getDate() + offset)
  return { x: at.getTime(), label: DATE_FORMAT.format(at) }
}))

// Check eligibility on every tick, but only invalidate curves when a row changes.
const quotas = computed<ReturnType<typeof weeklyQuota>[]>((previous) => {
  const next = props.accounts.map(a => weeklyQuota(a, props.now))
  if (previous && previous.length === next.length && next.every((row, i) => {
    const old = previous[i]!
    return row.a === old.a && row.message === old.message && row.limit === old.limit
      && row.models.length === old.models.length && row.models.every((model, j) => model === old.models[j])
  })) return previous
  return next
})

const groups = computed(() => {
  const at = forecastNow.value
  return Object.values(providers).flatMap(([name, icon]) => {
    const list = quotas.value.filter(({ a }) => providers[a.provider][0] === name)
    if (!list.length) return []
    const pooled = list.filter(row => row.limit)
    const pool = (id: string, label: string, color: string, limits: Limit[]) => {
      const forecast = quotaForecast(limits, at)
      return { id, label, color, forecast, outlook: quotaOutlook(forecast, at) }
    }
    const models = Map.groupBy(list.flatMap(row => row.models), model => model.name)
    const pools = [
      ...pooled.length ? [pool("all", models.size ? "All models" : "All accounts", quotaColor(list[0]!.a.provider), pooled.map(row => row.limit!))] : [],
      ...Array.from(models, ([model, limits]) => pool(model, model, "var(--ui-text-highlighted)", limits)),
    ]
    const ids = pooled.map(row => row.a.id)
    const past = quotaPast(rows.value, ids, at)
    const main = pools.find(({ id }) => id === "all")?.forecast
    const from = past[0]?.x ?? at
    return [{
      name, icon, list, pools,
      ticks: ticks.value.filter(tick => tick.x >= from),
      names: pooled.map(row => row.a.name),
      byTime: new Map([...past, ...main?.points ?? []].map(point => [point.x, point.accounts])),
      series: pools.map(({ id, label, color, forecast }) => ({
        id, label, color, area: id === "all", dashedFrom: at,
        points: id === "all" ? [...past, ...forecast.points] : forecast.points,
      })),
      bands: (main?.gaps ?? []).map(gap => ({ ...gap, tone: "error" as const })),
      markers: [
        ...(main?.resets ?? []).map(x => ({ x, dashed: true })),
        { x: at, label: "Now" },
        ...pools.flatMap(({ forecast }) => forecast.gaps.slice(0, 1).map(gap => ({ x: gap.from, y: 0, tone: "error" as const }))),
      ],
    }]
  })
})
</script>

<template>
  <div class="grid gap-10 text-sm tabular-nums" :class="compact && 'xl:grid-cols-2 xl:gap-12'">
    <section v-for="group in groups" :key="group.name" class="min-w-0 space-y-5">
      <div class="space-y-2">
        <h3 v-if="!group.pools.length" class="flex items-center gap-2 font-medium"><UiIcon :name="group.icon" class="size-5" />{{ group.name }}</h3>
        <div v-for="({ id, label, forecast, outlook }, i) in group.pools" :key="id" class="flex flex-wrap items-baseline gap-x-3">
          <h3 v-if="i === 0" class="flex items-baseline gap-2 font-medium"><UiIcon :name="group.icon" class="size-5 self-center" />{{ group.name }}</h3>
          <span v-if="i || id !== 'all'" :class="{ 'pl-7': i }">{{ label }}</span>
          <span class="font-medium">{{ percent(forecast.left) }} left</span>
          <span v-if="forecast.perDay" class="text-xs text-muted">{{ forecast.perDay.toFixed(1) }}% a day</span>
          <span class="text-xs sm:ml-auto" :class="outlook.out ? 'text-error' : 'text-muted'">{{ outlook.text }}</span>
        </div>
      </div>
      <div class="grid gap-6" :class="!compact && 'lg:grid-cols-[minmax(0,1fr)_15rem]'">
        <LineChart
          v-if="group.series.length" :label="`${group.name} weekly quota left`" description="The dotted line continues at this week's pace. Red marks time without quota."
          :series="group.series" :bands="group.bands" :markers="group.markers" :ticks="group.ticks" :max="100" :legend="group.series.length > 1" :format="percent" :format-x="formatTime"
          :style="compact ? COMPACT_STYLE : FULL_STYLE"
        >
          <template #tooltip="{ x, values }">
            <span data-slot="line-chart-tooltip-title">{{ formatTime(x) }}</span>
            <span v-for="{ series, value } in values" :key="series.id" data-slot="line-chart-tooltip-row">
              <span data-slot="line-chart-key" :style="{ '--line-chart-color': series.color }">{{ series.label }}</span>
              <span data-slot="line-chart-tooltip-value">{{ percent(value) }}</span>
            </span>
            <template v-if="group.names.length > 1">
              <span v-for="(left, i) in group.byTime.get(x)" :key="i" data-slot="line-chart-tooltip-row">
                <span class="truncate">{{ group.names[i] }}</span>
                <span data-slot="line-chart-tooltip-value">{{ left === null ? "–" : percent(left) }}</span>
              </span>
            </template>
          </template>
        </LineChart>
        <ul v-if="!compact" class="divide-y divide-default">
          <li v-for="{ a, limit, message } in group.list" :key="a.id">
            <button type="button" class="flex min-h-11 w-full items-center gap-3 text-left hover:underline" @click="$emit('select', a.id)">
              <span class="min-w-0 flex-1 truncate">{{ a.name }}</span>
              <span class="text-right" :class="!limit && 'text-muted'">
                {{ message }}
                <span v-if="limit?.renews" class="block text-xs text-muted">Resets in {{ remainingTime(limit.renews, minuteNow) }}</span>
              </span>
            </button>
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>
