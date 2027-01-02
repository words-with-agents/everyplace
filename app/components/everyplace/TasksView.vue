<script setup lang="ts">
import { formatTimeAgo, useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import { runSettings } from "../../../shared/computer-runs"
import { describeSchedule } from "../../../shared/schedule"
import { formatDuration } from "../../../shared/usage-view"
import { deliveryFailed, deliveryStatus, exactTime as exact } from "../../utils/deliveries"
import type { WorkspaceDetail } from "../../../shared/workspace"
import LoadError from "./LoadError.vue"
import PageHeader from "./PageHeader.vue"
import TaskForm, { type TaskSettings } from "./TaskForm.vue"

interface Run {
  id: string; at: number; outcome: string; state: string | null; machineId: string | null; detail: string | null
  claimedAt: number | null; finishedAt: number | null; scheduledFor: number | null
}
interface Task extends TaskSettings { enabled: boolean; nextRunAt: number | null; runs: Run[] }

const props = defineProps<{ workspace: WorkspaceDetail }>()
const base = `/api/workspaces/${props.workspace.id}/tasks`
const { data, error, refresh, status } = useLazyFetch<{ tasks: Task[] }>(base, { server: false, deep: false })
const TASKS_POLL_MS = 30_000
const tasks = computed(() => data.value?.tasks ?? [])
const editing = ref<{ mode: "new" | "edit" | "duplicate"; task?: Task }>()
const visibility = useDocumentVisibility()
const canPoll = computed(() => visibility.value === "visible" && !editing.value)
let lastRefreshAt = Date.now()
watch(data, () => { lastRefreshAt = Date.now() })
function pollTasks() {
  if (!canPoll.value || status.value === "pending") return
  lastRefreshAt = Date.now()
  void refresh()
}
const poll = useIntervalFn(pollTasks, TASKS_POLL_MS, { immediate: false })
watch(canPoll, (active) => {
  if (active && !import.meta.server) poll.resume()
  else poll.pause()
}, { immediate: true })
watch(visibility, (state, prev) => {
  if (state === "visible" && prev === "hidden" && !editing.value && Date.now() - lastRefreshAt >= TASKS_POLL_MS) {
    pollTasks()
  }
})
const toast = useToast()
const now = useClock(30_000)
const ago = (at: number) => formatTimeAgo(new Date(at), { max: "month" }, now.value)
// A slot that passed minutes ago is still waiting: every computer that could take it is off.
function due(at: number) {
  const left = at - now.value.getTime()
  return left < -300_000 ? "Waiting for a computer" : left < 60_000 ? "in a minute" : ago(at)
}
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))
const computer = (id: string) => names.value.get(id) ?? "Unpaired computer"
// Removing a task's computer leaves it with none, and it does not run until someone picks another.
const stranded = (task: Task) => !task.machineId && !task.anyComputer
const target = (task: Task) => task.machineId ? computer(task.machineId) : stranded(task) ? "Computer removed" : "Any computer with quota"
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const words = (task: Task) => describeSchedule(task.schedule) + ("at" in task.schedule && task.schedule.timeZone !== timeZone ? ` (${task.schedule.timeZone})` : "")
const took = (run: Run) => run.claimedAt && run.finishedAt ? formatDuration(run.finishedAt - run.claimedAt) : ""

const open = shallowRef(new Set<string>())
function toggle(id: string) {
  const next = new Set(open.value)
  if (!next.delete(id)) next.add(id)
  open.value = next
}

let opener: HTMLElement | null = null
const header = useTemplateRef<{ $el: HTMLElement }>("header")
function edit(mode: "new" | "edit" | "duplicate", task?: Task) {
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  editing.value = { mode, task }
}
async function closeForm(saved?: string) {
  editing.value = undefined
  if (saved) {
    toast.add({ title: `Saved ${saved}` })
    await refresh()
  }
  await nextTick()
  if (opener?.isConnected) opener.focus()
  else header.value?.$el.querySelector("h1")?.focus()
}

const busy = ref("")
async function act(task: Task, url: string, method: "POST" | "PATCH" | "DELETE", body?: object) {
  busy.value = task.id
  try {
    await $fetch(url, { method, body })
    return true
  } catch (e) {
    toast.add({ title: problemText(e), color: "error" })
    return false
  } finally {
    busy.value = ""
    await refresh()
  }
}
async function runNow(task: Task) {
  if (await act(task, `${base}/${task.id}/run`, "POST")) toast.add({ title: `Queued a run of ${task.name}` })
}
const setEnabled = (task: Task) => act(task, `${base}/${task.id}`, "PATCH", { enabled: !task.enabled })
const removing = ref<Task>()
async function remove() {
  const task = removing.value!
  if (await act(task, `${base}/${task.id}`, "DELETE")) toast.add({ title: `Deleted ${task.name}` })
  removing.value = undefined
}

function last(task: Task) {
  const run = task.runs[0]
  if (!run) return { text: "Never ran", failed: false }
  const failed = deliveryFailed(run)
  return { text: `${deliveryStatus(run)}${failed && run.detail ? `: ${run.detail}` : ""} · ${ago(run.at)}`, failed }
}
const actions = (task: Task) => [
  { label: "Run now", icon: "i-lucide-play", disabled: !task.enabled || stranded(task), run: () => runNow(task) },
  { label: "Edit", icon: "i-lucide-pencil", run: () => edit("edit", task) },
  { label: "Duplicate", icon: "i-lucide-copy", run: () => edit("duplicate", task) },
  task.enabled
    ? { label: "Pause", icon: "i-lucide-circle-pause", run: () => setEnabled(task) }
    : { label: "Resume", icon: "i-lucide-circle-play", run: () => setEnabled(task) },
  { label: "Delete", icon: "i-lucide-trash-2", run: () => { removing.value = task } },
]
</script>

<template>
  <div class="flex flex-col gap-6 text-sm">
    <PageHeader ref="header" :title="editing ? (editing.mode === 'edit' ? `Edit ${editing.task!.name}` : 'New task') : 'Tasks'">
      <UiButton v-if="tasks.length && workspace.machines.length" v-show="!editing" icon="i-lucide-plus" label="New task" @click="edit('new')" />
    </PageHeader>

    <TaskForm
      v-if="editing" :key="editing.mode + (editing.task?.id ?? '')"
      :workspace-id="workspace.id" :base="base" :machines="workspace.machines" :task="editing.task" :mode="editing.mode"
      @saved="closeForm" @cancel="closeForm()"
    />

    <div v-show="!editing" class="flex flex-col gap-6">
      <LoadError v-if="error && !data" title="Couldn’t load tasks" :loading="status === 'pending'" @retry="refresh()" />
      <p v-else-if="!data" role="status" class="text-muted">Loading tasks…</p>

      <div v-else-if="!tasks.length" class="everyplace-empty">
        <h2 class="text-lg font-semibold">No tasks yet</h2>
        <p class="max-w-[60ch] text-muted">Run a prompt on a schedule on one of your computers.</p>
        <UiButton v-if="workspace.machines.length" icon="i-lucide-plus" label="New task" @click="edit('new')" />
        <p v-else class="text-muted">Pair a computer first.</p>
      </div>

      <ul v-else class="flex flex-col">
        <li v-for="task in tasks" :key="task.id" v-memo="[task, open.has(task.id), busy === task.id, names, now]" class="border-t border-default py-3 first:border-t-0">
          <div class="flex flex-col gap-2 sm:grid sm:grid-cols-[minmax(0,1fr)_11rem_7rem_auto] sm:items-center sm:gap-4">
            <div class="min-w-0">
              <button
                type="button" class="group flex max-w-full items-center gap-1.5 text-left font-medium text-highlighted"
                :aria-expanded="open.has(task.id)" :aria-controls="`runs-${task.id}`" @click="toggle(task.id)"
              >
                <span class="truncate group-hover:underline">{{ task.name }}</span>
                <UiIcon name="i-lucide-chevron-right" class="shrink-0 text-dimmed transition-transform motion-reduce:transition-none" :class="open.has(task.id) && 'rotate-90'" />
              </button>
              <p class="mt-0.5 truncate text-xs" :class="last(task).failed ? 'text-error' : 'text-muted'">{{ last(task).text }}</p>
            </div>
            <p class="text-muted max-sm:hidden">{{ words(task) }}</p>
            <p class="tabular-nums sm:text-right max-sm:text-xs max-sm:text-muted">
              <span class="sm:hidden">{{ words(task) }} · </span>
              <span v-if="!task.enabled" class="text-muted">Paused</span>
              <span v-else-if="stranded(task)" class="text-warning">Computer removed</span>
              <UiTooltip v-else-if="task.nextRunAt" v-slot="{ trigger }" :text="exact.format(task.nextRunAt)">
                <time v-bind="trigger" tabindex="0" :aria-label="`Next run ${exact.format(task.nextRunAt)}`" :datetime="new Date(task.nextRunAt).toISOString()">{{ due(task.nextRunAt) }}</time>
              </UiTooltip>
            </p>
            <div class="flex items-center gap-0.5 max-sm:-ml-2">
              <UiTooltip v-for="action in actions(task)" :key="action.label" v-slot="{ trigger }" :text="action.label">
                <UiButton
                  v-bind="trigger" variant="ghost" size="sm" :icon="action.icon" :aria-label="`${action.label} ${task.name}`"
                  :aria-disabled="action.disabled || busy === task.id" :class="(action.disabled || busy === task.id) && 'opacity-50'"
                  @click="action.disabled || busy === task.id || action.run()"
                />
              </UiTooltip>
            </div>
          </div>

          <div v-if="open.has(task.id)" :id="`runs-${task.id}`" class="mt-3 flex flex-col gap-2 pb-1 text-xs">
            <p class="text-muted wrap-anywhere">{{ runSettings(task) }} · {{ target(task) }}</p>
            <ul v-if="task.runs.length" class="flex flex-col tabular-nums" :aria-label="`Recent runs of ${task.name}`">
              <li v-for="run in task.runs" :key="run.id" class="border-t border-default py-2 first:border-t-0">
                <div class="grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-[8rem_6rem_10rem_10rem_5rem]">
                  <span :title="exact.format(run.at)">{{ ago(run.at) }}</span>
                  <span class="text-muted">{{ run.scheduledFor ? "Scheduled" : "By hand" }}</span>
                  <span class="truncate text-muted">{{ run.machineId ? computer(run.machineId) : "No computer yet" }}</span>
                  <span :class="deliveryFailed(run) ? 'text-error' : 'text-muted'">{{ deliveryStatus(run) }}</span>
                  <span class="text-muted sm:text-right">{{ took(run) }}</span>
                </div>
                <p v-if="run.detail" class="mt-1 text-muted wrap-anywhere">{{ run.detail }}</p>
              </li>
            </ul>
            <p v-else class="text-muted">No runs yet.</p>
          </div>
        </li>
      </ul>
    </div>

    <LazyUiModal v-if="removing" :open="true" title="Delete this task?" :description="`${removing.name} and its run history will be removed.`" @update:open="removing = undefined">
      <template #footer>
        <div class="flex justify-end gap-2">
          <UiButton variant="ghost" label="Keep it" @click="removing = undefined" />
          <UiButton color="error" label="Delete task" :loading="busy === removing.id" @click="remove" />
        </div>
      </template>
    </LazyUiModal>
  </div>
</template>
