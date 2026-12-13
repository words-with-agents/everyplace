<script setup lang="ts">
import type { ComputerSession } from "../../../shared/computer-activity"
import { type UsageRange, shortDay } from "../../../shared/usage-view"
import { agentColor, agentName, sessionHistory } from "../../utils/computer-sessions"

const props = defineProps<{ rows: ComputerSession[]; now: number }>()
const range = defineModel<UsageRange>("range", { required: true })
defineEmits<{ history: [day?: string, agent?: string] }>()
const history = computed(() => sessionHistory(props.rows, range.value, props.now))
const count = (n: number) => n === 1 ? "1 session" : n + " sessions"
const tick = (day: string) => range.value === 30 ? shortDay(day) : new Date(day).toLocaleDateString("en", { weekday: "short", timeZone: "UTC" })
</script>

<template>
  <section class="mt-9" aria-label="Session history by day in UTC">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <button type="button" class="flex items-center gap-2 text-base font-semibold tracking-tight hover:underline" @click="$emit('history')">
        {{ count(history.count) }} <UiIcon name="i-lucide-arrow-up-right" class="text-sm text-muted" />
      </button>
      <div class="flex rounded-lg bg-muted p-0.5 text-xs" role="group" aria-label="Period">
        <button
          v-for="n in ([7, 30] as const)" :key="n" type="button" :aria-pressed="range === n"
          class="rounded-md px-2 py-1 font-medium text-muted aria-pressed:bg-default aria-pressed:text-highlighted aria-pressed:shadow-sm"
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
    <div class="plot mt-7 flex h-28 border-b border-default">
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
    <div class="mt-2 flex justify-between text-[11px] text-muted">
      <template v-for="(bin, i) in history.days" :key="bin.day">
        <span v-if="range === 7 || i % 6 === 0 || i === 29">{{ i === range - 1 ? "Today" : tick(bin.day) }}</span>
      </template>
    </div>
  </section>
</template>

<style scoped>
.plot { background: repeating-linear-gradient(to bottom, var(--ui-border) 0 1px, transparent 1px 33.333%); }
.bar { min-width: 0; }
</style>
