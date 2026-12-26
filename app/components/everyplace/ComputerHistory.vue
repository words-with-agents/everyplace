<script lang="ts">
const DAY = 86_400_000
const WEEKDAY_FORMAT = new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "UTC" })
const weekdayCache = new Map<string, string>()

function shortWeekday(day: string) {
  let formatted = weekdayCache.get(day)
  if (formatted !== undefined) return formatted
  formatted = WEEKDAY_FORMAT.format(new Date(`${day}T00:00:00Z`))
  if (weekdayCache.size >= 400) weekdayCache.clear()
  weekdayCache.set(day, formatted)
  return formatted
}
</script>

<script setup lang="ts">
import type { Machine } from "../../../shared/workspace"
import type { ComputerSession } from "../../../shared/computer-activity"
import { type UsageRange, shortDay } from "../../../shared/usage-view"
import { agentColor, agentName, sessionHistory } from "../../utils/computer-sessions"

const props = defineProps<{ rows: ComputerSession[]; now: number; machines?: Machine[] }>()
const range = defineModel<UsageRange>("range", { required: true })
defineEmits<{ history: [day?: string, agent?: string] }>()
const computerColor = useComputerColor()
const todayMs = computed(() => Math.floor(props.now / DAY) * DAY)
const history = computed(() => sessionHistory(props.rows, range.value, todayMs.value))
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
const count = (n: number) => n === 1 ? "1 session" : n + " sessions"
const tick = (day: string) => range.value === 30 ? shortDay(day) : shortWeekday(day)
</script>

<template>
  <section class="mt-9" aria-label="Session history by day in UTC">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <button type="button" class="flex items-center gap-2 text-base font-semibold tracking-tight hover:underline" @click="$emit('history')">
        {{ count(history.count) }} <UiIcon name="i-lucide-arrow-up-right" class="text-sm text-muted" />
      </button>
      <div v-if="!machines" class="flex rounded-lg bg-muted p-0.5 text-xs" role="group" aria-label="Period">
        <button
          v-for="n in ([7, 30] as const)" :key="n" type="button" :aria-pressed="range === n"
          class="rounded-md px-2 py-1 font-medium text-muted aria-pressed:bg-default aria-pressed:text-highlighted"
          @click="range = n"
        >{{ n }} days</button>
      </div>
    </div>
    <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1">
      <button
        v-for="[agent, total] in history.agents" :key="agent" type="button"
        class="flex items-center gap-1.5 text-xs wrap-anywhere text-muted hover:underline" @click="$emit('history', undefined, agent)"
      >
        <i :class="['size-2 shrink-0 rounded-xs', agentColor(agent)]" />
        {{ agentName(agent) }} <strong class="font-medium text-highlighted">{{ total }}</strong>
      </button>
    </div>
    <div class="mt-6 flex h-28 border-y border-default">
      <button
        v-for="bin in history.days" :key="bin.day" type="button"
        class="bar flex flex-1 items-end justify-center hover:bg-muted focus-visible:bg-muted"
        :aria-label="shortDay(bin.day) + ', ' + count(bin.count)" :title="shortDay(bin.day) + ' · ' + count(bin.count)"
        @click="$emit('history', bin.day)"
      >
        <span class="flex h-full w-[72%] max-w-12 flex-col-reverse">
          <span
            v-for="[agent] in history.agents" :key="agent" :class="agentColor(agent)"
            :style="{ height: ((bin.agents.get(agent) ?? 0) / history.peak) * 100 + '%' }"
          />
          <span v-if="!bin.count" class="h-0.5 bg-accented" />
        </span>
      </button>
    </div>
    <div class="mt-2 flex justify-between text-xs text-muted">
      <template v-for="(bin, i) in history.days" :key="bin.day">
        <span v-if="range === 7 || i % 6 === 0 || i === 29">{{ i === range - 1 ? "Today" : tick(bin.day) }}</span>
      </template>
    </div>
    <template v-if="machines && history.count">
      <h2 class="mt-8 mb-3 text-sm font-medium">Sessions by agent and computer</h2>
      <button v-for="[agent, total] in history.agents" :key="agent" type="button" class="flex w-full items-center gap-3 py-1 text-xs hover:underline" @click="$emit('history', undefined, agent)">
        <span class="w-1/4 truncate text-left">{{ agentName(agent) }}</span>
        <span class="flex h-3 flex-1 overflow-hidden rounded-full bg-muted">
          <span v-for="machine in machines" :key="machine.id" :style="{ width: (history.computers.get(agent)?.get(machine.id) ?? 0) / history.count * 100 + '%', background: computerColor(machine.id) }"
            :title="machine.name + ' · ' + count(history.computers.get(agent)?.get(machine.id) ?? 0)" />
        </span>
        <span class="w-8 text-right tabular-nums">{{ total }}</span>
      </button>
      <div v-if="history.busiest" class="mt-8">
        <h2 class="mb-3 text-sm font-medium">Session starts by hour and weekday <span class="text-muted">UTC</span></h2>
        <div class="grid grid-cols-[2rem_repeat(24,minmax(0,1fr))] items-center gap-0.5 text-xs text-muted">
          <template v-for="(hours, d) in history.starts" :key="d">
            <span>{{ weekdays[d] }}</span>
            <span v-for="(n, hour) in hours" :key="hour" class="h-5 rounded-xs bg-inverted"
              :style="{ opacity: 0.06 + n / history.busiest * 0.94 }" :title="weekdays[d] + ' ' + hour + ':00 UTC · ' + count(n)">
              <span v-if="n" class="sr-only">{{ weekdays[d] }} {{ hour }}:00 UTC · {{ count(n) }}</span>
            </span>
          </template>
          <span />
          <span v-for="hour in [0, 4, 8, 12, 16, 20]" :key="hour" class="col-span-4">{{ hour }}h</span>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.bar { min-width: 0; }
</style>
