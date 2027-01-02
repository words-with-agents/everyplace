<script setup lang="ts">
import { formatTimeAgo, useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import { diagnoseItems, diagnoseMachines } from "../../../shared/doctor"
import { online } from "../../utils/computer"
import { agentName, sessionTitle } from "../../utils/computer-sessions"
import ComputerDevice from "./ComputerDevice.vue"
import PageHeader from "./PageHeader.vue"
import WorkflowsView from "./WorkflowsView.vue"
import type { Workflow } from "../../utils/workflows"
import { providers, quotaColor, quotaForecast, quotaOutlook, weeklyQuota } from "../../utils/quota-window"
import { remainingTime, type ProxyAccount } from "../../../shared/teleproxy-quota"
import type { View, WorkspaceDetail } from "../../../shared/workspace"

const ExecutorImport = defineAsyncComponent(() => import("./ExecutorImport.vue"))
const HomeCards = defineAsyncComponent(() => import("./HomeCards.vue"))
const QuotaForecast = defineAsyncComponent(() => import("./QuotaForecast.vue"))

const props = defineProps<{ workspace: WorkspaceDetail; views: readonly View[] }>()
const emit = defineEmits<{ start: [entry: Workflow]; go: [view: View]; computer: [id: string]; actions: []; sessions: []; account: [id?: string]; refresh: [] }>()

if (import.meta.server) prioritizeText(injectHead())

const { everyplaceBuilt } = useRuntimeConfig().public
const clock = useClock(15_000)
// A quota can reset between SSR and hydration. Match the server until Home mounts.
const initialTime = ref<Date>()
if (import.meta.server || (import.meta.client && useNuxtApp().isHydrating)) {
  initialTime.value = useState("home-time", () => clock.value).value
  onMounted(() => { initialTime.value = undefined })
}
const now = computed(() => initialTime.value ?? clock.value)
const scope = useComputerScope()
function openOn(id: string, view: View) {
  scope.value = id
  emit("go", view)
}
const EMPTY_ACCOUNTS: ProxyAccount[] = []
const TELEPROXY_POLL_MS = 60_000
const teleproxy = computed(() => props.views.includes("teleproxy"))
const { data, refresh, status: teleproxyStatus } = useLazyFetch(
  () => `/api/workspaces/${props.workspace.id}/teleproxy` as const,
  { deep: false, immediate: teleproxy.value, watch: false },
)
let lastAccountsKey = ""
const accounts = computed<ProxyAccount[]>((previous) => {
  const current = data.value?.report
  if (!current || current.machineId !== props.workspace.primaryMachineId) {
    lastAccountsKey = ""
    return EMPTY_ACCOUNTS
  }
  const key = current.snapshot ? `${current.machineId}\0${current.snapshot}` : ""
  if (key && key === lastAccountsKey && previous) return previous
  lastAccountsKey = key
  return current.accounts ?? EMPTY_ACCOUNTS
})
const forecastOpen = ref(false)
const activityOpen = ref(false)
const FORECAST_BUCKET_MS = 300_000
const forecastNow = computed(() => Math.floor(now.value.getTime() / FORECAST_BUCKET_MS) * FORECAST_BUCKET_MS)
// Recheck expiry on each clock tick, but only invalidate forecasts when quota rows change.
const quotaRows = computed<ReturnType<typeof weeklyQuota>[]>((previous) => {
  const at = now.value.getTime()
  const rows = accounts.value.map(a => weeklyQuota(a, at))
  if (previous?.length === rows.length && rows.every((row, i) => {
    const prev = previous[i]!
    return row.a === prev.a && row.message === prev.message && row.limit === prev.limit
      && row.models.length === prev.models.length && row.models.every((model, j) => model === prev.models[j])
  })) return previous
  return rows
})
const groups = computed(() => {
  const at = forecastNow.value
  return Array.from(Map.groupBy(quotaRows.value, row => row.a.provider), ([provider, rows]) => {
    const limits = rows.flatMap(row => row.limit ?? [])
    const outlook = limits.length ? quotaOutlook(quotaForecast(limits, at), at) : null
    return { provider, rows, warning: outlook?.out ? outlook.text : "" }
  })
})
const visibility = typeof useDocumentVisibility === "function" ? useDocumentVisibility() : null
const canPollTeleproxy = computed(() => teleproxy.value && (!visibility || visibility.value === "visible"))
let lastTeleproxyRefresh = teleproxy.value ? Date.now() : 0
function refreshTeleproxy() {
  if (!canPollTeleproxy.value || teleproxyStatus?.value === "pending") return
  lastTeleproxyRefresh = Date.now()
  void refresh({ dedupe: "defer" })
}
const teleproxyPoll = useIntervalFn(refreshTeleproxy, TELEPROXY_POLL_MS, { immediate: false })
watch(canPollTeleproxy, (active) => {
  if (active && !import.meta.server) teleproxyPoll?.resume()
  else teleproxyPoll?.pause()
}, { immediate: true })
if (visibility) {
  watch(visibility, (state, prev) => {
    if (state === "visible" && prev === "hidden" && teleproxy.value && Date.now() - lastTeleproxyRefresh >= TELEPROXY_POLL_MS) {
      refreshTeleproxy()
    }
  })
}
watch([() => props.workspace.id, teleproxy], ([id, enabled], [prevId, prevEnabled]) => {
  if (!enabled) return
  if (id !== prevId || !prevEnabled) {
    if (!visibility || visibility.value === "visible") {
      lastTeleproxyRefresh = Date.now()
      void refresh({ dedupe: "defer" })
    } else {
      lastTeleproxyRefresh = 0
    }
  }
})
function activityPage(page: "sessions" | "actions") {
  scope.value = ""
  if (page === "sessions") emit("sessions")
  else emit("actions")
}
const machines = computed(() => props.workspace.machines)
const items = computed(() => props.workspace.items)
const itemCounts = computed(() => {
  const counts: Record<string, number> = {}
  for (const item of items.value) counts[item.kind] = (counts[item.kind] ?? 0) + 1
  return counts
})
const count = (kind: string) => itemCounts.value[kind] ?? 0
// Saving the first connection refreshes Home while other rows may still need review.
const importerMounted = computed<boolean>(previous => previous || !count("connection"))

const pending = computed(() => [
  { done: machines.value.length > 0, title: "Pair a computer", view: "computers" as const },
  { done: count("skill") > 0, title: "Add a skill", view: "add-skill" as const },
  { done: count("connection") > 0, title: "Connect an app", view: "connections" as const },
].filter((step) => !step.done))

const { sessions: activity, links } = useComputerSessions(() => machines.value.map(m => m.id))
const machineNames = computed(() => new Map(machines.value.map(m => [m.id, m.name])))
const runningByMachine = computed(() => {
  const counts = new Map<string, number>()
  for (const s of activity.value) {
    if (s.status === "running") counts.set(s.machineId, (counts.get(s.machineId) ?? 0) + 1)
  }
  return counts
})
const computers = computed((previous: { machine: WorkspaceDetail["machines"][number]; online: boolean; live: boolean; running: number }[] | undefined) => {
  const next = machines.value.map(machine => ({
    machine,
    online: online(machine, now.value),
    live: links.value.get(machine.id) === "live",
    running: runningByMachine.value.get(machine.id) ?? 0,
  }))
  if (previous && previous.length === next.length && next.every((row, i) => {
    const prev = previous[i]!
    return prev.machine === row.machine && prev.online === row.online && prev.live === row.live && prev.running === row.running
  })) return previous
  return next
})

// Without a live computer or accounts, Activity only holds empty cards.
const hasActivity = computed(() => accounts.value.length > 0 || computers.value.some(row => row.live))

const allShown = ref(false)
type DiagnosticRow = { key: string; icon: string; title: string; detail: string; urgent: boolean; open: () => void }
const itemFindings = computed<DiagnosticRow[]>(() => diagnoseItems(items.value).map(({ icon, title, detail, level, view }) => ({
  key: `item:${view}`, icon, title, detail, urgent: level === "act", open: () => emit("go", view),
})))
const diagnosticAttention = computed<DiagnosticRow[]>((previous) => {
  const at = now.value.getTime()
  const next = [
    ...machines.value.flatMap(machine => diagnoseMachines({ revision: props.workspace.revision, items: items.value, machines: [machine] }, at, everyplaceBuilt)
      .map(({ icon, title, detail, level, view }) => ({ key: `machine:${machine.id}`, icon, title, detail, urgent: level === "act", open: () => openOn(machine.id, view) }))),
    ...itemFindings.value,
  ].sort((a, b) => Number(b.urgent) - Number(a.urgent))
  if (previous && previous.length === next.length && next.every((row, i) => {
    const prev = previous[i]!
    return prev.key === row.key && prev.icon === row.icon && prev.title === row.title && prev.detail === row.detail && prev.urgent === row.urgent
  })) return previous
  return next
})
const attention = computed(() => [
  ...activity.value.filter(s => s.status === "waiting").map(s => ({
    icon: "i-lucide-message-circle-question", title: sessionTitle(s), urgent: true, open: () => activityPage("sessions"),
    detail: [`${agentName(s.agent)} needs input`, machines.value.length > 1 && machineNames.value.get(s.machineId)].filter(Boolean).join(" · "),
  })),
  ...diagnosticAttention.value,
])
</script>

<template>
  <div class="flex flex-col gap-8">
    <PageHeader title="Home" />
    <section v-if="accounts.length" class="space-y-4 border-b border-default pb-7">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-semibold">Weekly quota</h2>
        <UiButton v-if="accounts.length > 1" variant="ghost" size="sm" label="All accounts" @click="emit('account')" />
      </div>
      <div class="grid gap-6" :class="accounts.length > 1 && 'xl:grid-cols-2 xl:gap-12'">
        <div v-for="{ provider, rows, warning } in groups" :key="provider" class="min-w-0" :class="accounts.length === 1 && 'max-w-xl'">
          <h3 class="mb-2 flex items-center gap-2 text-sm font-medium">
            <UiIcon :name="providers[provider][1]" class="size-5" />{{ providers[provider][0] }}
            <span v-if="warning" class="ml-auto text-right text-xs font-normal text-error">{{ warning }}</span>
          </h3>
          <button v-for="{ a, limit, message } in rows" :key="a.id" type="button" class="grid min-h-11 w-full items-center gap-2 text-left text-sm tabular-nums"
            :class="accounts.length === 1 ? 'grid-cols-[1fr_auto]' : 'grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[6rem_1fr_4.5rem_8rem]'"
            @click="emit('account', a.id)">
            <span v-if="accounts.length > 1" class="truncate">{{ a.name }}</span>
            <span v-if="limit" class="col-span-full row-start-2 h-2 overflow-hidden rounded-full bg-accented" :class="accounts.length > 1 && 'sm:col-span-1 sm:row-start-auto'">
              <span class="block h-full rounded-full" :style="{ width: limit.left + '%', background: quotaColor(provider) }" />
            </span>
            <span class="font-medium" :class="[accounts.length === 1 && 'text-2xl', limit ? accounts.length > 1 && 'text-right' : 'col-end-[-1] text-right']">{{ message }}</span>
            <span v-if="limit?.renews" class="text-right text-xs text-muted" :class="accounts.length > 1 && 'max-sm:col-span-full'">Resets in {{ remainingTime(limit.renews, now.getTime()) }}</span>
          </button>
        </div>
      </div>
      <details v-if="accounts.length > 1" @toggle="forecastOpen = ($event.target as HTMLDetailsElement).open">
        <summary class="cursor-pointer text-sm font-medium text-muted">Quota forecast</summary>
        <QuotaForecast v-if="forecastOpen" compact class="mt-4" :accounts="accounts" :now="now.getTime()" :primary="workspace.primaryMachineId" @select="emit('account', $event)" />
      </details>
    </section>

    <div class="grid min-w-0 gap-9" :class="machines.length > 1 && 'xl:grid-cols-2 xl:gap-x-12'">
      <section v-if="attention.length" class="min-w-0" :class="machines.length <= 1 && 'max-w-xl'">
        <h2 class="flex min-h-8 items-center gap-2 text-lg font-semibold">Needs attention <span class="text-base font-normal text-muted tabular-nums">{{ attention.length }}</span></h2>
        <button v-for="(row, i) in attention.slice(0, allShown ? undefined : 5)" :key="i" type="button" class="everyplace-row gap-3 py-2.5" @click="row.open">
          <UiIcon :name="row.icon" class="size-5 shrink-0" :class="row.urgent ? 'text-action' : 'text-muted'" />
          <span class="min-w-0 flex-1">
            <span class="block truncate font-medium">{{ row.title }}</span>
            <span class="block text-xs text-muted wrap-anywhere">{{ row.detail }}</span>
          </span>
          <UiIcon name="i-lucide-chevron-right" class="text-muted" />
        </button>
        <UiButton v-if="attention.length > 5 && !allShown" class="-ml-3" variant="ghost" size="sm" :label="`Show ${attention.length - 5} more`" @click="allShown = true" />
      </section>
      <section v-if="machines.length > 1" class="min-w-0">
        <div class="flex min-h-8 items-center gap-2">
          <h2 class="text-lg font-semibold">Computers</h2>
          <UiButton class="-mr-3 rounded-full" variant="ghost" size="sm" icon="i-lucide-settings" aria-label="Manage computers" @click="emit('go', 'computers')" />
        </div>
        <button v-for="row in computers" :key="row.machine.id" type="button" class="everyplace-row min-h-14 gap-4 py-2" @click="emit('computer', row.machine.id)">
          <span class="relative shrink-0" :class="!row.online && 'opacity-40'" aria-hidden="true">
            <ComputerDevice :icon="row.machine.icon" class="w-12" />
            <span v-if="row.online" :key="row.machine.lastSeen" class="home-dot" />
          </span>
          <span class="min-w-0 flex-1 truncate font-medium">{{ row.machine.name }}</span>
          <span class="text-muted tabular-nums">
            <template v-if="!row.online">Seen {{ formatTimeAgo(new Date(row.machine.lastSeen), {}, now) }}</template>
            <template v-else-if="row.live">{{ row.running }} running</template>
          </span>
        </button>
      </section>
      <WorkflowsView v-if="views.includes('workflows')" :workspace="workspace" compact @all="emit('go', 'workflows')" @start="emit('start', $event)" />
    </div>
    <details v-if="hasActivity" @toggle="activityOpen = ($event.target as HTMLDetailsElement).open">
      <summary class="cursor-pointer text-sm font-medium text-muted">Activity</summary>
      <HomeCards v-if="activityOpen" class="mt-4" :computers="computers" :accounts="accounts" :teleproxy="teleproxy" :now="now.getTime()"
        @sessions="activityPage('sessions')" @actions="activityPage('actions')" @account="emit('account', $event)" />
    </details>
    <details v-show="pending.length" class="text-sm">
      <summary class="cursor-pointer font-medium">Getting started</summary>
      <ul>
        <li v-for="step in pending" :key="step.title">
          <button type="button" class="everyplace-row gap-3 py-3 font-medium text-action" @click="emit('go', step.view)">
            <span class="flex-1">{{ step.title }}</span>
            <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
          </button>
        </li>
      </ul>
      <div v-if="importerMounted" v-show="!count('connection')" class="border-t border-default pt-4">
        <ExecutorImport :workspace="workspace" @refresh="emit('refresh')" />
      </div>
    </details>
  </div>
</template>

<style scoped>
.home-dot { position: absolute; right: -2px; bottom: -1px; width: 9px; height: 9px; border: 1px solid var(--ui-border); border-radius: 999px; background: var(--ink); }
/* Ripples once each time the computer reports. */
.home-dot::after { content: ""; position: absolute; inset: 0; border-radius: inherit; box-shadow: 0 0 0 1.5px var(--ink); opacity: 0; animation: home-ping 1.3s cubic-bezier(.2, .6, .3, 1); }
@keyframes home-ping { from { scale: 1; opacity: 1; } to { scale: 2.6; opacity: 0; } }
</style>
