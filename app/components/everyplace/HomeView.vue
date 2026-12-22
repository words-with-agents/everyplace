<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import { diagnoseItems, diagnoseMachines, mergeFindings } from "../../../shared/doctor"
import { chats } from "~~/shared/chat"
import { online } from "../../utils/computer"
import ChatSetup from "./ChatSetup.vue"
import ComputerDevice from "./ComputerDevice.vue"
import HomeCards from "./HomeCards.vue"
import SyncButton from "./SyncButton.vue"
import QuotaForecast from "./QuotaForecast.vue"
import PageHeader from "./PageHeader.vue"
import WorkflowsView from "./WorkflowsView.vue"
import type { Workflow } from "../../utils/workflows"
import { providers, quotaColor, quotaForecast, quotaOutlook, weeklyQuota } from "../../utils/quota-window"
import { remainingTime } from "../../../shared/teleproxy"
import type { View, WorkspaceDetail } from "../../../shared/workspace"

const ExecutorImport = defineAsyncComponent(() => import("./ExecutorImport.vue"))

const props = defineProps<{ workspace: WorkspaceDetail; views: readonly View[] }>()
const emit = defineEmits<{ start: [entry: Workflow]; go: [view: View]; computer: [id: string]; actions: []; sessions: []; account: [id?: string]; refresh: [] }>()

if (import.meta.server) prioritizeText(injectHead())

const setup = ref<InstanceType<typeof ChatSetup>>()
const { everyplaceBuilt } = useRuntimeConfig().public
const now = useClock(15_000)
const scope = useComputerScope()
function openDoctor(id: string) {
  scope.value = id
  emit("go", "doctor")
}
const teleproxy = props.views.includes("teleproxy")
const { data, refresh } = useLazyFetch(`/api/workspaces/${props.workspace.id}/teleproxy` as const, { server: false, immediate: teleproxy })
const accounts = computed(() => data.value?.report?.machineId === props.workspace.primaryMachineId ? data.value?.report?.accounts ?? [] : [])
const forecastOpen = ref(false)
const activityOpen = ref(false)
const groups = computed(() => {
  const at = now.value.getTime()
  return Array.from(Map.groupBy(accounts.value.map(a => weeklyQuota(a, at)), row => row.a.provider), ([provider, rows]) => {
    const limits = rows.flatMap(row => row.limit ?? [])
    const outlook = limits.length ? quotaOutlook(quotaForecast(limits, at), at) : null
    return { provider, rows, warning: outlook?.out ? outlook.text : "" }
  })
})
watch(now, () => { if (teleproxy && !document.hidden) void refresh({ dedupe: "defer" }) })
function activityPage(page: "sessions" | "actions") {
  scope.value = ""
  if (page === "sessions") emit("sessions")
  else emit("actions")
}
const machines = computed(() => props.workspace.machines)
const items = computed(() => props.workspace.items)
const itemFindings = computed(() => diagnoseItems(items.value))
const itemCounts = computed(() => {
  const counts: Record<string, number> = {}
  for (const item of items.value) counts[item.kind] = (counts[item.kind] ?? 0) + 1
  return counts
})
const count = (kind: string) => itemCounts.value[kind] ?? 0
// Saving the first connection refreshes Home while other rows may still need review.
const importerMounted = computed<boolean>(previous => previous || !count("connection"))

const pending = computed(() => [
  { done: count("skill") > 0, title: "Add a skill", view: "add-skill" as const },
  { done: count("connection") > 0, title: "Connect an app", view: "connections" as const },
].filter((step) => !step.done))

const { sessions: activity, links } = useComputerSessions(() => machines.value.map(m => m.id))
// The row already names the computer.
function shortTitle(title: string, name: string) {
  const prefix = [`${name} is `, `${name} `].find(text => title.startsWith(text)) ?? ""
  return title.slice(prefix.length, title.endsWith(` on ${name}`) ? -` on ${name}`.length : undefined)
}
const computers = computed(() => machines.value.map(machine => {
  const sessions = activity.value.filter(s => s.machineId === machine.id)
  const findings = mergeFindings(diagnoseMachines({ revision: props.workspace.revision, items: items.value, machines: [machine] }, now.value.getTime(), everyplaceBuilt), [])
  return {
    machine, finding: findings[0], more: findings.length - 1,
    title: findings[0] ? shortTitle(findings[0].title, machine.name) : (machine.doctor?.result ? "No findings" : "Not checked"),
    online: online(machine, now.value),
    live: links.value.get(machine.id) === "live",
    running: sessions.filter(s => s.status === "running").length,
    waiting: sessions.filter(s => s.status === "waiting").length,
  }
}))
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

    <div class="grid min-w-0 gap-9" :class="machines.length > 1 && 'xl:grid-cols-2'">
      <WorkflowsView v-if="views.includes('workflows')" :workspace="workspace" compact @all="emit('go', 'workflows')" @start="emit('start', $event)" />
      <section v-if="machines.length > 1" class="flex min-w-0 flex-col gap-2">
        <div class="flex min-h-8 items-center gap-2">
          <h2 class="text-lg font-semibold">Computers</h2>
          <UiButton class="-mr-3 rounded-full" variant="ghost" size="sm" icon="i-lucide-settings" aria-label="Manage computers" @click="emit('go', 'computers')" />
        </div>
        <table class="home-computers">
          <thead>
            <tr><th scope="col"><span class="sr-only">Computer</span></th><th scope="col">Sessions</th><th scope="col"><span class="sr-only">Doctor</span></th></tr>
          </thead>
          <tbody>
            <tr v-for="row in computers" :key="row.machine.id">
              <td>
                <button type="button" class="flex min-h-11 w-full min-w-0 items-center gap-4 text-left underline-offset-4 hover:underline" @click="emit('computer', row.machine.id)">
                  <span class="relative shrink-0 max-sm:hidden" :class="!row.online && 'opacity-40'" aria-hidden="true">
                    <ComputerDevice :icon="row.machine.icon" class="w-12" />
                    <span v-if="row.online" :key="row.machine.lastSeen" class="home-dot" />
                  </span>
                  <span class="min-w-0">
                    <span class="block truncate font-medium">{{ row.machine.name }}</span>
                    <span v-if="!row.online" class="block text-xs text-muted">Seen {{ formatTimeAgo(new Date(row.machine.lastSeen), {}, now) }}</span>
                  </span>
                </button>
              </td>
              <td class="tabular-nums">
                <span :class="!row.running && 'text-dimmed'">{{ row.live ? row.running : "–" }}</span>{{ " " }}
                <span v-if="row.waiting" class="ml-2 text-xs text-action">{{ row.waiting }} {{ row.waiting === 1 ? "needs" : "need" }} input</span>
              </td>
              <td>
                <button type="button" class="flex min-h-11 w-full min-w-0 items-center justify-end gap-2 text-right underline-offset-4 hover:underline" @click="openDoctor(row.machine.id)">
                  <UiIcon :name="row.finding?.icon ?? (row.machine.doctor?.result ? 'i-lucide-check' : 'i-lucide-minus')" class="shrink-0" :class="row.finding?.level === 'act' ? 'text-action' : 'text-muted'" />
                  <span class="min-w-0 wrap-anywhere first-letter:uppercase" :class="row.finding?.level !== 'act' && 'text-muted'">
                    {{ row.title }}<span v-if="row.more > 0" class="text-muted">, {{ row.more }} more</span>
                  </span>
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
    <details v-if="machines.length" @toggle="activityOpen = ($event.target as HTMLDetailsElement).open">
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

    <div>
      <details class="text-sm">
        <summary class="cursor-pointer font-medium">Use your plugins</summary>
        <div class="flex min-h-8 items-center justify-between gap-2">
          <a href="/docs" class="text-sm text-muted underline underline-offset-4">How sync works</a>
        </div>
        <ul class="divide-y divide-default">
          <li v-for="(chat, name) in chats" :key="name">
            <button type="button" class="everyplace-row gap-3 py-3 font-medium" @click="setup?.open(name)">
              <UiIcon :name="chat.icon" class="size-5" />
              <span><span class="sr-only">Use in </span>{{ name }}</span>
              <UiIcon name="i-lucide-arrow-right" class="ml-auto text-muted" />
            </button>
          </li>
          <li class="flex flex-wrap items-center gap-3 py-3">
            <UiIcon name="i-lucide-monitor" class="size-5 shrink-0" />
            <h3 class="min-w-0 flex-1 text-sm font-medium">Claude Code &amp; Codex</h3>
            <SyncButton v-if="machines.length" label="Sync all" :workspace-id="workspace.id" @refresh="emit('refresh')" />
            <UiButton v-else class="rounded-full" variant="outline" size="sm" label="Pair computer" @click="emit('go', 'computers')" />
          </li>
        </ul>
        <p class="flex flex-wrap gap-x-4 text-xs text-muted tabular-nums">
          <button type="button" class="hover:text-highlighted" @click="emit('go', 'skills')">{{ count("skill") }} skills</button>
          <button type="button" class="hover:text-highlighted" @click="emit('go', 'connections')">{{ count("connection") }} connections</button>
          <button v-if="itemFindings.length" type="button" class="text-action" @click="emit('go', 'doctor')">{{ itemFindings.length }} to review</button>
        </p>
        <ChatSetup ref="setup" :workspace="workspace" @refresh="emit('refresh')" />
      </details>
    </div>
  </div>
</template>

<style scoped>
.home-computers { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: var(--text-sm); text-align: left; }
.home-computers th { padding-bottom: 8px; font-size: var(--text-xs); font-weight: 400; color: var(--ui-text-muted); }
.home-computers th:nth-child(2) { width: 24%; }
.home-computers :is(th, td):not(:last-child) { padding-right: 20px; }
.home-computers td { padding-block: 8px; }
.home-computers tr:not(tbody > :last-child) { border-bottom: 1px solid var(--ui-border); }
.home-dot { position: absolute; right: -2px; bottom: -1px; width: 9px; height: 9px; border: 1px solid var(--ui-border); border-radius: 999px; background: var(--ink); }
/* Ripples once each time the computer reports. */
.home-dot::after { content: ""; position: absolute; inset: 0; border-radius: inherit; box-shadow: 0 0 0 1.5px var(--ink); opacity: 0; animation: home-ping 1.3s cubic-bezier(.2, .6, .3, 1); }
@keyframes home-ping { from { scale: 1; opacity: 1; } to { scale: 2.6; opacity: 0; } }
</style>
