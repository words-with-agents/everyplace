<script setup lang="ts">
import { nextRun, weekdays, type TaskSchedule } from "../../../shared/schedule"
import type { Machine } from "../Workspace.vue"
import { exactTime as exact } from "../../utils/deliveries"
import RunBlocker from "./RunBlocker.vue"
import RunSettings from "./RunSettings.vue"

export interface TaskSettings {
  id: string; name: string; prompt: string; schedule: TaskSchedule; provider: string; model: string
  options: Record<string, string>; project: string; worktreeBase: string | null; machineId: string | null; anyComputer: boolean
}

const props = defineProps<{ workspaceId: string; base: string; machines: Machine[]; task?: TaskSettings; mode: "new" | "edit" | "duplicate" }>()
const emit = defineEmits<{ saved: [name: string]; cancel: [] }>()

const every = [
  { value: "hour", label: "Every hour", short: "Hourly" }, { value: "6h", label: "Every 6 hours", short: "6 hours" },
  { value: "day", label: "Every day", short: "Daily" }, { value: "week", label: "Every week", short: "Weekly" },
] as const
// Monday first, as people read a week.
const week = [1, 2, 3, 4, 5, 6, 0]

const source = props.task
const daily = source?.schedule.every === "day" || source?.schedule.every === "week" ? source.schedule : undefined
// The task's computer was removed. The form says so until someone picks another, and saving leaves it as it is.
const stranded = props.mode === "edit" && !!source && !source.machineId && !source.anyComputer
const form = reactive({
  name: source ? props.mode === "duplicate" ? source.name.slice(0, 75) + " copy" : source.name : "",
  prompt: source?.prompt ?? "",
  provider: source?.provider ?? "",
  model: source?.model ?? "",
  project: source?.project ?? "",
  worktreeBase: source?.worktreeBase ?? "",
  machineId: stranded ? "removed" : source?.machineId ?? "",
  every: source?.schedule.every ?? "day",
  at: daily?.at ?? "09:00",
  days: daily?.every === "day" ? daily.days : [0, 1, 2, 3, 4, 5, 6],
  weekDay: daily?.every === "week" ? daily.days[0]! : 1,
})
const busy = ref(false)
const failure = ref("")

// An edited task keeps its own time zone, so 09:00 stays the same moment when someone edits it from elsewhere.
const localZone = exact.resolvedOptions().timeZone
const timeZone = source?.schedule.timeZone ?? localZone
const schedule = computed((): TaskSchedule => form.every === "hour" || form.every === "6h"
  ? { every: form.every, timeZone }
  : { every: form.every, at: form.at, days: form.every === "week" ? [form.weekDay] : form.days.toSorted((a, b) => a - b), timeZone })
const valid = computed(() => form.every !== "day" || form.days.length > 0)
const nextAt = computed(() => valid.value && /^\d\d:\d\d$/.test(form.at) ? nextRun(schedule.value, Date.now()) : null)

function toggleDay(day: number) {
  form.days = form.days.includes(day) ? form.days.filter(d => d !== day) : [...form.days, day]
}

async function save() {
  busy.value = true
  failure.value = ""
  const settings = { name: form.name, prompt: form.prompt, provider: form.provider.trim(), model: form.model.trim(), project: form.project.trim() }
  try {
    if (props.mode === "edit") {
      // A new schedule counts from now. An unchanged one keeps its next run, so renaming a task doesn't skip a run that is due.
      const rescheduled = JSON.stringify(schedule.value) !== JSON.stringify(source!.schedule)
      await $fetch(`${props.base}/${source!.id}`, {
        method: "PATCH",
        body: { ...settings, ...(rescheduled && { schedule: schedule.value }), worktreeBase: form.worktreeBase.trim() || null, ...(form.machineId !== "removed" && { machineId: form.machineId || null }) },
      })
    } else {
      await $fetch(props.base, {
        method: "POST",
        body: {
          ...settings, schedule: schedule.value, options: source?.options ?? {},
          ...(form.worktreeBase.trim() && { worktreeBase: form.worktreeBase.trim() }),
          ...(form.machineId && { machineId: form.machineId }),
        },
      })
    }
    emit("saved", form.name)
  } catch (e) {
    const data = (e as { data?: { message?: string; data?: { issues?: { message: string }[] } } }).data
    failure.value = data?.data?.issues?.[0]?.message ?? data?.message ?? "That didn’t work. Try again."
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="flex max-w-2xl flex-col gap-4" @submit.prevent="save">
    <RunBlocker :needs-t3="!!form.worktreeBase.trim() || !!Object.keys(source?.options ?? {}).length" :machines="machines" :machine-id="form.machineId" :provider="form.provider" :project="form.project" />
    <UiFormField label="Name"><UiInput v-model="form.name" required maxlength="80" placeholder="Morning review" autocomplete="off" autofocus /></UiFormField>
    <UiFormField label="Prompt"><UiTextarea v-model="form.prompt" class="min-h-28 w-full" :rows="4" autoresize required /></UiFormField>
    <fieldset class="flex flex-col gap-3">
      <legend class="mb-2 font-medium">Schedule</legend>
      <div class="everyplace-segment self-start" role="group" aria-label="How often">
        <button v-for="option in every" :key="option.value" type="button" :aria-pressed="form.every === option.value" :aria-label="option.label" @click="form.every = option.value">
          <span class="max-sm:hidden">{{ option.label }}</span><span class="sm:hidden">{{ option.short }}</span>
        </button>
      </div>
      <div v-if="form.every === 'day' || form.every === 'week'" class="flex flex-wrap items-center gap-3">
        <UiInput v-model="form.at" type="time" required :aria-label="timeZone === localZone ? 'Time' : `Time in ${timeZone}`" class="w-32" />
        <span v-if="timeZone !== localZone" class="text-xs text-muted">{{ timeZone }}</span>
        <select v-if="form.every === 'week'" v-model="form.weekDay" aria-label="Day" class="cursor-pointer bg-default pointer-coarse:min-h-11">
          <option v-for="day in week" :key="day" :value="day">{{ weekdays[day] }}</option>
        </select>
        <div v-else class="flex flex-wrap gap-1" role="group" aria-label="Days">
          <button v-for="day in week" :key="day" type="button" class="everyplace-chip max-sm:px-2!" :aria-pressed="form.days.includes(day)" :aria-label="weekdays[day]" @click="toggleDay(day)">{{ weekdays[day]!.slice(0, 3) }}</button>
        </div>
      </div>
      <p v-if="!valid" class="text-xs text-error">Pick at least one day.</p>
      <p v-else-if="nextAt" class="text-xs text-muted">Next run {{ exact.format(nextAt) }}<span v-if="timeZone !== localZone"> (local time, {{ localZone }})</span></p>
    </fieldset>
    <RunSettings :worktree-base="form.worktreeBase" :workspace-id="workspaceId" v-model:provider="form.provider" v-model:model="form.model" v-model:project="form.project" v-model:machine-id="form.machineId" :machines="machines" :removed="stranded" />
    <UiFormField label="Worktree base">
      <UiInput v-model="form.worktreeBase" placeholder="origin/main" autocomplete="off" spellcheck="false" />
    </UiFormField>
    <p v-if="failure" class="text-error" role="alert">{{ failure }}</p>
    <div class="flex flex-wrap gap-2">
      <UiButton type="submit" :label="mode === 'edit' ? 'Save task' : 'Create task'" :loading="busy" :disabled="!valid" />
      <UiButton variant="ghost" label="Cancel" @click="emit('cancel')" />
    </div>
  </form>
</template>
