<script lang="ts">
const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const SKILL_ACTIONS: Record<SkillActionName, string> = {
  "skill.created": "Created", "skill.updated": "Updated", "skill.proposed": "Proposed", "skill.approved": "Approved",
  "skill.restored": "Restored", "skill.published": "Published", "skill.installed": "Installed",
}
</script>

<script setup lang="ts">
import { useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import type { ProxyAccount } from "../../../shared/teleproxy"
import type { SkillActionName } from "../../../server/utils/skill-authorship"
import type { WorkspaceDetail } from "../Workspace.vue"
import { agentName, sessionStates, sessionTitle } from "../../utils/computer-sessions"
import { syncStatus } from "../../utils/computer"
import ComputerLinkNote from "./ComputerLinkNote.vue"
import LoadError from "./LoadError.vue"
import PageHeader from "./PageHeader.vue"

interface SkillEvent { id: number; name: string; version: number; action: SkillActionName; at: number; agent: string | null }
interface LogRow { key: string; title: string; detail: string; outcome: string; time: string; strong?: boolean }

const props = defineProps<{ workspace: WorkspaceDetail; teleproxy: boolean }>()
defineEmits<{ go: [view: "teleproxy"] }>()

type Source = "Sessions" | "Skills" | "Teleproxy"
const sources: Source[] = ["Sessions", "Skills", ...(props.teleproxy ? ["Teleproxy" as const] : [])]
const source = ref<Source>("Sessions")

const path = `/api/workspaces/${props.workspace.id}`
const { sessions, links, loaded } = useComputerSessions(() => props.workspace.machines.map(m => m.id))
const skills = useLazyFetch<{ events: SkillEvent[] }>(`${path}/skill-log`, { server: false, deep: false })
const teleproxy = useLazyFetch<{ report: { updatedAt: number; accounts: ProxyAccount[] } | null }>(`${path}/teleproxy`, {
  server: false, deep: false, immediate: props.teleproxy,
})
const active = computed(() => source.value === "Sessions" ? null : ({ Skills: skills, Teleproxy: teleproxy })[source.value])

const scope = useComputerScope()
const now = useClock(15_000)
const computers = useScopedMachines(() => props.workspace)
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))

const sessionRows = computed<LogRow[]>(() => sessions.value
  .filter(s => !scope.value || s.machineId === scope.value)
  .toSorted((a, b) => b.updatedAt - a.updatedAt)
  .map(s => ({
    key: `${s.machineId}:${s.id}`,
    title: sessionTitle(s),
    detail: [agentName(s.agent), (s.title || s.question) && s.project, !scope.value && names.value.get(s.machineId)].filter(Boolean).join(" · "),
    outcome: sessionStates[s.status].label,
    time: TIMESTAMP_FORMAT.format(s.updatedAt),
    strong: s.status === "waiting" || s.status === "failed",
  })))
const skillRows = computed<LogRow[]>(() => (skills.data.value?.events ?? []).map(e => ({
  key: String(e.id),
  title: e.name,
  detail: [`v${e.version}`, e.agent && agentName(e.agent)].filter(Boolean).join(" · "),
  outcome: SKILL_ACTIONS[e.action],
  time: TIMESTAMP_FORMAT.format(e.at),
})))
// The proxy reports counts per 10-minute window, oldest first, labelled in its own local time.
const teleproxyRows = computed<LogRow[]>(() => (teleproxy.data.value?.report?.accounts ?? [])
  .flatMap(account => account.activity.toReversed().map((bucket, age) => ({ account, bucket, age })))
  .filter(({ bucket }) => bucket.success + bucket.failed > 0)
  .sort((a, b) => a.age - b.age)
  .map(({ account, bucket }) => {
    const total = bucket.success + bucket.failed
    return {
      key: `${account.id}:${bucket.time}`,
      title: account.name,
      detail: `${total.toLocaleString("en")} ${total === 1 ? "request" : "requests"}`,
      outcome: bucket.failed ? `${bucket.failed.toLocaleString("en")} failed` : "OK",
      time: bucket.time,
      strong: bucket.failed > 0,
    }
  }))
const notLive = computed(() => computers.value.filter(m => links.value.get(m.id) !== "live"))
const rows = computed(() => ({ Sessions: sessionRows, Skills: skillRows, Teleproxy: teleproxyRows })[source.value].value)

const limit = ref(50)
watch([source, scope], () => { limit.value = 50 })

const visibility = useDocumentVisibility()
function poll() {
  const request = active.value
  if (request && visibility.value === "visible" && request.status.value !== "pending") void request.refresh()
}
watch([visibility, source], poll)
useIntervalFn(poll, 30_000)
</script>

<template>
  <div class="flex w-full max-w-3xl flex-col gap-6 text-sm tabular-nums">
    <PageHeader title="Logs">
      <div class="everyplace-segment" role="group" aria-label="Log source">
        <button v-for="name in sources" :key="name" type="button" :aria-pressed="source === name" @click="source = name">{{ name }}</button>
      </div>
    </PageHeader>

    <ul v-if="source === 'Skills' && computers.length" aria-label="Sync now" class="flex flex-wrap gap-x-5 gap-y-1 text-xs">
      <li v-for="machine in computers" :key="machine.id" class="flex gap-1.5">
        <span class="font-medium">{{ machine.name }}</span>
        <span class="text-muted">{{ syncStatus(machine, workspace.revision, now).label }}</span>
      </li>
    </ul>

    <ComputerLinkNote v-if="source === 'Sessions' && loaded" :workspace="workspace" :machines="notLive" :links="links" />
    <LoadError
      v-if="active?.error.value && !active.data.value" :title="`${source} log unavailable`" label="Retry log"
      :loading="active.status.value === 'pending'" @retry="active.refresh()"
    />
    <p v-else-if="active ? !active.data.value : !loaded" role="status" class="text-muted">Loading…</p>
    <div v-else-if="!rows.length" class="text-muted">
      <template v-if="source === 'Sessions'">
        <p v-if="!notLive.length">No sessions.</p>
      </template>
      <p v-else-if="source === 'Skills'">No skill changes recorded.</p>
      <template v-else>
        <p>No recent requests reported.</p>
        <UiButton class="mt-3" variant="outline" label="Open Teleproxy" @click="$emit('go', 'teleproxy')" />
      </template>
    </div>
    <section v-else>
      <p v-if="source === 'Teleproxy'" class="pb-2 text-xs text-muted">
        10-minute windows, proxy time · Reported {{ TIMESTAMP_FORMAT.format(teleproxy.data.value!.report!.updatedAt) }}
      </p>
      <ul>
        <li v-for="row in rows.slice(0, limit)" :key="row.key" class="flex justify-between gap-3 border-b border-default py-2.5">
          <div class="min-w-0">
            <p class="truncate font-medium text-highlighted">{{ row.title }}</p>
            <p class="truncate text-xs text-muted">{{ row.detail }}</p>
          </div>
          <div class="shrink-0 text-right">
            <p :class="row.strong ? 'font-medium' : 'text-muted'">{{ row.outcome }}</p>
            <p class="text-xs text-muted">{{ row.time }}</p>
          </div>
        </li>
      </ul>
      <UiButton v-if="rows.length > limit" class="mt-3" variant="outline" label="Show more" @click="limit += 50" />
    </section>
  </div>
</template>
