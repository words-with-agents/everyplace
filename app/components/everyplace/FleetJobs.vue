<script lang="ts">
const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const timestamp = (time: number) => TIMESTAMP_FORMAT.format(time)
</script>

<script setup lang="ts">
import { useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import { jobUsage, type MachineJobs } from "../../../shared/jobs"
import { formatDuration, shortDay } from "../../../shared/usage-view"
import type { WorkspaceDetail } from "../Workspace.vue"
import ComputerLinkNote from "./ComputerLinkNote.vue"
import JobDials from "./JobDials.vue"
import LiveRing from "./LiveRing.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machineId?: string; analytics?: boolean }>()
const { reports: live, history, links, loaded, status, refresh } = useComputerJobs(() => props.workspace.machines.map(m => m.id))
const visibility = useDocumentVisibility()
const now = useClock(15_000)
const liveNow = ref(Date.now())
const lane = ref("")
const selected = useComputerScope()
const machines = computed(() => props.workspace.machines)
const machineById = computed(() => new Map(machines.value.map(m => [m.id, m])))
const scopeId = computed(() => props.analytics ? selected.value : props.machineId)
const reports = computed(() => live.value.filter(r => !scopeId.value || scopeId.value === r.machineId))
const scopedHistory = computed(() => history.value.filter(r => !scopeId.value || scopeId.value === r.machineId))
const notLive = computed(() => machines.value.filter(m => (!scopeId.value || scopeId.value === m.id) && links.value.get(m.id) !== "live"))
const name = (id: string) => machineById.value.get(id)?.name
const stale = (report: MachineJobs) => now.value.getTime() - report.reportedAt >= 120_000
const fresh = computed(() => reports.value.filter(r => !stale(r)))
const queue = computed(() => fresh.value.flatMap(r => r.queue.map((job, index) => ({ ...job, key: `${r.machineId}:${index}`, machineId: r.machineId, machine: name(r.machineId) })))
  .sort((a, b) => a.submittedAt - b.submittedAt))
const queueIndex = computed(() => {
  const byMachine = new Map<string, (typeof queue.value)[number][]>()
  const keys = new Set<string>()
  let runningCount = 0
  for (const job of queue.value) {
    keys.add(job.key)
    if (job.startedAt != null) runningCount++
    const list = byMachine.get(job.machineId)
    if (list) list.push(job)
    else byMachine.set(job.machineId, [job])
  }
  return { byMachine, keys, running: runningCount }
})
const dials = computed(() => {
  const byId = machineById.value
  const byMachine = queueIndex.value.byMachine
  return reports.value.map(report => ({
    machine: byId.get(report.machineId)!,
    jobs: byMachine.get(report.machineId) ?? [],
    stale: stale(report),
  }))
})
const active = ref<string>()
const liveTick = useIntervalFn(() => { liveNow.value = Date.now() }, 1000, { immediate: false })
watch([() => !props.analytics && queue.value.length > 0, visibility], ([hasLiveQueue, state]) => {
  if (hasLiveQueue && state !== "hidden") {
    liveNow.value = Date.now()
    if (!import.meta.server) liveTick.resume()
  } else {
    liveTick.pause()
  }
}, { immediate: true })
const running = computed(() => queueIndex.value.running)
const liveCount = computed(() => fresh.value.reduce((n, r) => n + r.liveCount, 0))
const recent = computed(() => scopedHistory.value.flatMap(r => r.recent.map(job => ({ ...job, machine: name(r.machineId) })))
  .sort((a, b) => b.endedAt - a.endedAt).slice(0, 20))
const today = computed(() => Math.floor(now.value.getTime() / 86_400_000))
const usage = computed(() => jobUsage(scopedHistory.value, lane.value, today.value * 86_400_000))
const projects = computed(() => scopedHistory.value.flatMap(r => r.projects.map(p => ({ ...p, machine: name(r.machineId) })))
  .sort((a, b) => b.runMs - a.runMs).slice(0, 10))
const elapsed = (start: number) => formatDuration(Math.max(0, liveNow.value - start))
function remaining(job: MachineJobs["queue"][number]) {
  const left = job.startedAt && job.estimateMs ? job.startedAt + job.estimateMs - liveNow.value : 0
  return left > 0 ? formatDuration(left) : ""
}
const QUEUE_ROWS = 50
const allJobs = ref(false)
watch([scopeId, () => props.workspace.id], () => { allJobs.value = false })
const shownQueue = computed(() => allJobs.value ? queue.value : queue.value.slice(0, QUEUE_ROWS))
const queueList = useTemplateRef("queueList")
async function showAllJobs() {
  allJobs.value = true
  await nextTick()
  // The button that had the focus is gone, so continue at the first new row.
  queueList.value?.querySelectorAll<HTMLElement>("[tabindex]")[QUEUE_ROWS]?.focus()
}
</script>

<template>
  <div class="flex flex-col gap-6 text-sm tabular-nums">
    <header class="flex flex-wrap items-center justify-between gap-3">
      <h2 v-if="analytics" class="text-lg font-semibold">Fleetjobs</h2>
      <h1 v-else class="computer-heading">Jobs</h1>
      <select v-if="analytics" v-model="selected" class="max-w-full bg-default" aria-label="Computer">
        <option value="">All computers</option>
        <option v-for="m in workspace.machines" :key="m.id" :value="m.id">{{ m.name }}</option>
      </select>
      <LiveRing v-else :status="status" :seconds="15" @refresh="refresh()" />
    </header>
    <ComputerLinkNote v-if="loaded" what="jobs" :workspace="workspace" :machines="notLive" :links="links" />
    <p v-if="!loaded" role="status">Loading jobs…</p>
    <p v-else-if="!reports.length" class="text-muted">No live computer runs fleetjobs.</p>
    <template v-else>
      <JobDials v-if="!analytics" class="my-4" :computers="dials" :now="liveNow" :active="active !== undefined && queueIndex.keys.has(active) ? active : undefined" />
      <section v-if="!analytics">
        <h2 class="mb-2 flex flex-wrap items-baseline gap-2 font-medium">
          Live queue
          <span v-if="liveCount" class="text-xs font-normal text-muted">
            {{ queue.length === liveCount ? `${running} running · ${liveCount - running} queued` : `${liveCount} jobs` }}
          </span>
        </h2>
        <p v-if="fresh.length && !queue.length" class="py-2 text-muted">No jobs running or queued.</p>
        <div ref="queueList">
          <div v-for="job in shownQueue" :key="job.key" v-memo="[job, elapsed(job.startedAt ?? job.submittedAt), remaining(job)]" tabindex="-1"
            class="flex items-center justify-between gap-3 border-b border-default py-2.5 last:border-b-0" @mouseenter="active = job.key" @mouseleave="active = undefined">
            <div class="min-w-0">
              <p class="truncate font-medium">{{ job.project }}</p>
              <p class="text-xs wrap-anywhere text-muted">{{ job.machine }} · {{ job.lane }}{{ job.remote ? ' · remote' : '' }}</p>
            </div>
            <div class="shrink-0 text-right">
              <p>{{ job.startedAt ? 'Running' : 'Queued' }} · {{ elapsed(job.startedAt ?? job.submittedAt) }}</p>
              <p v-if="job.startedAt" class="text-xs text-muted">Waited {{ formatDuration(job.startedAt - job.submittedAt) }}</p>
              <p v-if="remaining(job)" class="text-xs text-muted">About {{ remaining(job) }} left</p>
              <p v-else-if="job.estimateMs" class="text-xs text-muted">Est. run {{ formatDuration(job.estimateMs) }}</p>
            </div>
          </div>
        </div>
        <UiButton v-if="shownQueue.length < queue.length" class="mt-2" variant="ghost" icon="i-lucide-chevron-down" :label="`Show all ${queue.length} jobs`" @click="showAllJobs" />
        <p v-if="queue.length < liveCount" class="mt-2 text-xs text-muted">Showing the first 100 jobs per computer.</p>
      </section>
      <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        <p v-for="r in reports" :key="r.machineId" class="wrap-anywhere">{{ name(r.machineId) }} · {{ stale(r) ? 'Queue unavailable. Last report' : 'Updated' }} {{ timestamp(r.reportedAt) }}</p>
      </div>
      <section class="flex flex-col gap-4">
        <header class="flex flex-wrap items-center justify-between gap-2">
          <h2 class="font-medium">Last 7 days <span class="text-xs text-muted">UTC</span></h2>
          <select v-model="lane" class="bg-default text-xs" aria-label="History lane">
            <option value="">Both lanes</option><option value="heavy">Heavy</option><option value="light">Light</option>
          </select>
        </header>
        <p v-if="!usage.count" class="text-muted">No completed runs in this period.</p>
        <template v-else>
          <dl class="grid grid-cols-3 gap-3">
            <div v-for="[label, value] in [['Completed', usage.count], ['Average wait', formatDuration(usage.wait)], ['Average run', formatDuration(usage.run)]]" :key="label">
              <dt class="text-xs text-muted">{{ label }}</dt>
              <dd class="mt-1 text-lg font-medium">{{ value }}</dd>
            </div>
          </dl>
          <p>{{ usage.waitedLonger }} of {{ usage.count }} jobs waited longer than they ran.</p>
          <div>
            <div class="mb-1 flex justify-end gap-3 text-xs text-muted">
              <span><i class="inline-block size-2 rounded-sm bg-action" /> Wait</span>
              <span><i class="inline-block size-2 rounded-sm bg-quiet" /> Run</span>
            </div>
            <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-1 text-xs">
              <template v-for="day in usage.days" :key="day.day">
                <span>{{ shortDay(day.day) }}</span>
                <div class="flex h-2 overflow-hidden rounded-sm" aria-hidden="true">
                  <i class="bg-action" :style="{ width: (day.wait ?? 0) / usage.peak * 100 + '%' }" />
                  <i class="bg-quiet" :style="{ width: (day.run ?? 0) / usage.peak * 100 + '%' }" />
                </div>
                <span v-if="day.count" class="text-right text-muted">
                  <span class="sr-only">Average wait </span>{{ formatDuration(day.wait) }} /
                  <span class="sr-only">average run </span>{{ formatDuration(day.run) }}
                </span>
                <span v-else class="text-right text-muted">–</span>
              </template>
            </div>
          </div>
          <p class="text-xs text-muted">{{ usage.failed }} nonzero exits · {{ usage.retried }} retried · {{ usage.remote }} ran remotely</p>
        </template>
        <p v-if="usage.neverStarted" class="text-xs text-muted">{{ usage.neverStarted }} jobs ended before starting and are excluded from averages.</p>
      </section>
      <section v-if="analytics && projects.length">
        <h2 class="font-medium">Most run time by project</h2>
        <p class="my-1 text-xs text-muted">Both lanes · seven days per computer at its last report</p>
        <div v-for="(p, index) in projects" :key="index" class="flex justify-between gap-3 border-b border-default py-2 last:border-b-0">
          <div class="min-w-0"><p class="truncate">{{ p.project }}</p><p class="text-xs text-muted">{{ p.machine }} · {{ p.count }} jobs</p></div>
          <div class="shrink-0 text-right">{{ formatDuration(p.runMs) }}<p class="text-xs text-muted">{{ formatDuration(p.waitMs) }} queued</p></div>
        </div>
      </section>
      <section v-if="!analytics && recent.length">
        <h2 class="mb-1 font-medium">Recent jobs</h2>
        <div v-for="(job, index) in recent" :key="index" class="flex flex-wrap justify-between gap-2 border-b border-default py-2.5 last:border-b-0">
          <div class="min-w-0">
            <p class="truncate">{{ job.project }} · {{ job.startedAt == null ? 'Never started' : job.failed ? 'Failed' : 'Passed' }}</p>
            <p class="text-xs wrap-anywhere text-muted">{{ job.machine }} · {{ job.lane }}{{ job.remote ? ' · remote' : '' }}{{ job.retried ? ' · retried' : '' }}</p>
          </div>
          <div class="text-right text-xs text-muted">
            <p>{{ timestamp(job.endedAt) }}</p>
            <p v-if="job.startedAt != null">{{ formatDuration(job.endedAt - job.submittedAt - (job.runMs ?? job.endedAt - job.startedAt)) }} wait · {{ formatDuration(job.runMs ?? job.endedAt - job.startedAt) }} run</p>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
