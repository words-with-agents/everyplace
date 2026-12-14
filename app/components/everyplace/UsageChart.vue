<!--
  Adapted from T3 Code's usage page (https://github.com/pingdotgg/t3code).
  MIT License. Copyright (c) 2026 T3 Tools Inc.
  Modifications copyright (c) 2026 onmax.

  Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
  associated documentation files (the "Software"), to deal in the Software without restriction,
  including without limitation the rights to use, copy, modify, merge, publish, distribute,
  sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
  furnished to do so, subject to the following conditions:

  The above copyright notice and this permission notice shall be included in all copies or
  substantial portions of the Software.

  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
  NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
  NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
  DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
  OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
-->
<script setup lang="ts">
import { formatTokens, formatUsd, PROVIDERS } from "../../../shared/usage-cost"
import type { PeriodTotals, UsageProvider } from "../../../shared/usage-cost"
import { shortDay } from "../../../shared/usage-view"

const props = defineProps<{ days: PeriodTotals[]; providers: UsageProvider[]; metric: "cost" | "tokens" }>()
const W = 960
const H = 260
const TOP = 8
const TICKS = 4
const value = (day: PeriodTotals, provider: UsageProvider) => {
  const entry = day.byProvider[provider]
  return props.metric === "cost" ? entry?.costUsd ?? 0 : entry?.totalTokens ?? 0
}
const total = (day: PeriodTotals) => props.providers.reduce((sum, provider) => sum + value(day, provider), 0)
const format = (v: number) => (props.metric === "cost" ? formatUsd(v) : formatTokens(v))

// A nice round maximum, so the axis reads 0, 1, 2, 3, 4 steps of 1, 2 or 5 times a power of ten.
const scale = computed(() => {
  const peak = Math.max(0, ...props.days.map(total))
  if (peak <= 0) return { max: TICKS, ticks: [0, 1, 2, 3, 4], labeled: false }
  const raw = peak / TICKS
  const power = 10 ** Math.floor(Math.log10(raw))
  const step = ([1, 2, 5, 10].find(m => m * power >= raw) ?? 10) * power
  return { max: step * TICKS, ticks: Array.from({ length: TICKS + 1 }, (_, i) => i * step), labeled: true }
})
const x = (i: number) => (props.days.length < 2 ? W / 2 : (i / (props.days.length - 1)) * W)
const y = (v: number) => TOP + (1 - v / scale.value.max) * (H - TOP)
// Providers stack in order; each band is the area between its running total and the one below.
const bands = computed(() => {
  const below = props.days.map(() => 0)
  return props.providers.map((provider) => {
    const lower = [...below]
    props.days.forEach((day, i) => { below[i]! += value(day, provider) })
    const top = props.days.map((_, i) => `${x(i)},${y(below[i]!)}`)
    const bottom = props.days.map((_, i) => `${x(i)},${y(lower[i]!)}`).reverse()
    return { provider, area: `M${top.join("L")}L${bottom.join("L")}Z`, line: `M${top.join("L")}` }
  })
})
const labels = computed(() => {
  const every = Math.ceil(props.days.length / 7)
  return props.days.map((day, i) => ({ i, text: shortDay(day.day) })).filter(({ i }) => i % every === 0 || i === props.days.length - 1)
})
const active = ref<number>()
const summary = (day: PeriodTotals) => `${shortDay(day.day)}: ${props.providers.map(p => `${PROVIDERS[p].label} ${format(value(day, p))}`).join(", ")}`
</script>

<template>
  <figure class="flex flex-col gap-1">
    <div class="relative ml-14">
      <svg :viewBox="`0 0 ${W} ${H}`" preserveAspectRatio="none" class="h-56 w-full overflow-visible" role="img" :aria-label="metric === 'cost' ? 'Daily cost by provider' : 'Daily processed tokens by provider'" @mouseleave="active = undefined">
        <line v-for="tick in scale.ticks" :key="tick" x1="0" :x2="W" :y1="y(tick)" :y2="y(tick)" stroke="currentColor" class="text-default" vector-effect="non-scaling-stroke" />
        <g v-for="band in bands" :key="band.provider">
          <path :d="band.area" :fill="PROVIDERS[band.provider].color" fill-opacity="0.18" />
          <path :d="band.line" fill="none" :stroke="PROVIDERS[band.provider].color" stroke-width="2" vector-effect="non-scaling-stroke" />
        </g>
        <template v-if="active !== undefined">
          <line :x1="x(active)" :x2="x(active)" y1="0" :y2="H" stroke="currentColor" class="text-muted" vector-effect="non-scaling-stroke" />
        </template>
        <rect v-for="(day, i) in days" :key="day.day" :x="x(i) - W / days.length / 2" y="0" :width="W / days.length" :height="H" fill="transparent" @mouseenter="active = i">
          <title>{{ summary(day) }}</title>
        </rect>
      </svg>
      <div class="pointer-events-none absolute inset-y-0 right-full w-14 pr-2 text-right text-xs tabular-nums text-muted" aria-hidden="true">
        <span v-for="tick in scale.ticks" :key="tick" class="absolute right-2 -translate-y-1/2" :style="{ top: `${(y(tick) / H) * 100}%` }">{{ scale.labeled ? (tick === 0 ? "0" : format(tick)) : "" }}</span>
      </div>
    </div>
    <div class="relative ml-14 h-4 text-xs text-muted" aria-hidden="true">
      <span v-for="label in labels" :key="label.i" class="absolute -translate-x-1/2 whitespace-nowrap" :style="{ left: `${(x(label.i) / W) * 100}%` }">{{ label.text }}</span>
    </div>
    <table class="sr-only">
      <caption>{{ metric === "cost" ? "Daily cost by provider" : "Daily processed tokens by provider" }}</caption>
      <thead><tr><th scope="col">Day</th><th v-for="p in providers" :key="p" scope="col">{{ PROVIDERS[p].label }}</th></tr></thead>
      <tbody><tr v-for="day in days" :key="day.day"><th scope="row">{{ shortDay(day.day) }}</th><td v-for="p in providers" :key="p">{{ format(value(day, p)) }}</td></tr></tbody>
    </table>
  </figure>
</template>
