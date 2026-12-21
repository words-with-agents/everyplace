<script setup lang="ts">
import { formatTokens, formatUsd } from "../../../shared/usage-cost"
import type { PeriodTotals } from "../../../shared/usage-cost"
import { shortDay } from "../../../shared/usage-view"

/** Parts are stacked from the bottom up; each has one count per day. */
const props = defineProps<{ days: PeriodTotals[]; parts: { key: string; label: string; color?: string; tokens: number[] }[] }>()
const WEEKDAY = new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "UTC" })
// A round top for the axis close above the tallest bar, so the bars fill the height.
const top = computed(() => {
  const peak = Math.max(0, ...props.days.map(d => d.totalTokens))
  if (!peak) return 0
  const power = 10 ** Math.floor(Math.log10(peak))
  return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(m => m * power >= peak) ?? 10) * power
})
const step = computed(() => (props.days.length <= 7 ? 1 : props.days.length <= 30 ? 7 : 15))
const bars = computed(() => props.days.map((day, i) => {
  const today = i === props.days.length - 1
  const fromEnd = props.days.length - 1 - i
  const date = new Date(`${day.day}T00:00:00Z`)
  const label = today ? "Today" : fromEnd % step.value ? "" : step.value === 1 ? WEEKDAY.format(date) : shortDay(day.day)
  const parts = props.parts.map(({ key, label, color, tokens }) => ({ key, label, color, tokens: tokens[i]! })).filter(part => part.tokens)
  const name = `${shortDay(day.day)}${today ? " so far" : ""}`
  const total = `${formatTokens(day.totalTokens)} tokens, ${formatUsd(day.costUsd)}`
  return {
    day, today, label, name, total, parts, wide: fromEnd % (step.value * 2) === 0,
    height: top.value ? `${(day.totalTokens / top.value) * 100}%` : "0",
    text: `${name}: ${total}${parts.length > 1 ? ` · ${parts.map(part => `${part.label} ${formatTokens(part.tokens)}`).join(", ")}` : ""}`,
  }
}))

// One tab stop for the whole chart; the arrow keys move between days.
const focused = ref(props.days.length - 1)
watch(() => props.days.length, n => { focused.value = n - 1 })
function move(event: KeyboardEvent) {
  const by = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[event.key]
  if (by === undefined) return
  event.preventDefault()
  focused.value = Math.min(props.days.length - 1, Math.max(0, focused.value + by))
  ;(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("[data-bar]")[focused.value]?.focus()
}
</script>

<template>
  <figure class="flex flex-col gap-2">
    <div class="flex gap-2">
      <div class="relative h-44 w-10 shrink-0 text-xs tabular-nums text-dimmed" aria-hidden="true">
        <span v-if="top" class="absolute right-0 -translate-y-1/2">{{ formatTokens(top) }}</span>
        <span v-if="top" class="absolute top-1/2 right-0 -translate-y-1/2">{{ formatTokens(top / 2) }}</span>
        <span class="absolute top-full right-0 -translate-y-1/2">0</span>
      </div>
      <div class="relative h-44 min-w-0 flex-1">
        <div v-for="line in ['top-0', 'top-1/2', 'bottom-0']" :key="line" class="absolute inset-x-0 border-t border-default" :class="line" />
        <div class="absolute inset-0 flex items-end gap-px sm:gap-[3px]" role="group" aria-label="Tokens per day" @keydown="move">
          <UiTooltip v-for="(bar, i) in bars" :key="bar.day.day">
            <template #content>
              <span class="flex justify-between gap-6 font-medium whitespace-nowrap"><span>{{ bar.name }}</span><span class="tabular-nums">{{ bar.total }}</span></span>
              <span v-for="part in bar.parts.toReversed()" :key="part.key" class="mt-1 flex items-center gap-1.5">
                <i class="size-2 shrink-0 rounded-full ring-1 ring-current/25" :style="{ background: part.color }" /><span class="min-w-0 flex-1 truncate">{{ part.label }}</span><span class="pl-4 tabular-nums">{{ formatTokens(part.tokens) }}</span>
              </span>
            </template>
            <template #default="{ trigger }">
              <div v-bind="trigger" data-bar role="img" :tabindex="i === focused ? 0 : -1" :aria-label="bar.text" class="flex h-full min-w-0 flex-1 items-end rounded-xs outline-none hover:bg-elevated focus-visible:bg-elevated" @focus="focused = i">
                <div class="usage-bar flex w-full flex-col-reverse overflow-hidden rounded-t-xs" :data-today="bar.today || undefined" :style="{ height: bar.height }">
                  <i v-for="part in bar.parts" :key="part.key" class="block min-h-0 basis-0" :style="{ flexGrow: part.tokens, background: part.color }" />
                </div>
              </div>
            </template>
          </UiTooltip>
        </div>
      </div>
    </div>
    <div class="ml-12 flex h-4 gap-px text-xs text-muted sm:gap-[3px]" aria-hidden="true">
      <span v-for="bar in bars" :key="bar.day.day" class="relative min-w-0 flex-1">
        <span v-if="bar.label" class="absolute left-1/2 -translate-x-1/2 whitespace-nowrap" :class="[bar.today && 'text-highlighted', !bar.wide && !bar.today && step > 1 && 'max-sm:hidden']">{{ bar.label }}</span>
      </span>
    </div>
  </figure>
</template>

<style scoped>
/* Today is still counting, so its bar is hatched. */
.usage-bar[data-today] { mask: repeating-linear-gradient(135deg, black 0 2px, rgb(0 0 0 / 0.35) 2px 5px); }
</style>
