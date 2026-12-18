<script setup lang="ts">
import { describeSchedule, nextRun, type TaskSchedule } from "../../../shared/schedule"
import { exactTime as exact } from "../../utils/deliveries"

const timeZone = exact.resolvedOptions().timeZone
const options: { label: string; schedule: TaskSchedule }[] = [
  { label: "Hourly", schedule: { every: "hour", timeZone } },
  { label: "Weekdays", schedule: { every: "day", at: "09:00", days: [1, 2, 3, 4, 5], timeZone } },
  { label: "Weekly", schedule: { every: "week", at: "09:00", days: [1], timeZone } },
]
const picked = ref(1)
const schedule = computed(() => options[picked.value]!.schedule)
</script>

<template>
  <figure aria-label="Example task" class="rounded-xl bg-muted p-3 sm:p-5">
    <div class="rounded-lg border border-default bg-default p-3 sm:p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-muted">Morning review · Example</span>
        <div role="group" aria-label="Example schedule" class="flex rounded-md border border-default p-0.5">
          <button
            v-for="(option, i) in options"
            :key="option.label"
            type="button"
            class="rounded px-2 py-1.5 text-xs text-muted aria-pressed:bg-elevated aria-pressed:text-highlighted"
            :aria-pressed="picked === i"
            @click="picked = i"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
      <div aria-live="polite">
        <p class="mt-2 text-lg font-semibold tabular-nums text-highlighted">{{ describeSchedule(schedule) }}</p>
        <p class="text-xs tabular-nums text-muted">Next run {{ exact.format(nextRun(schedule, Date.now())) }}</p>
      </div>
    </div>
  </figure>
</template>
