<script setup lang="ts">
import type { ComputerSession } from "../../../shared/computer-activity"
import type { ComputerLink } from "../../utils/link-sessions"
import { shortDay, utcDay, type UsageRange } from "../../../shared/usage-view"
import type { Machine, WorkspaceDetail } from "../../../shared/workspace"
import { agentName, sessionDay, sessionStates as states, sessionTitle as title, sessionTrack } from "../../utils/computer-sessions"
import ComputerLinkNote from "./ComputerLinkNote.vue"
import ComputerCapacity from "./ComputerCapacity.vue"
import ComputerDevice from "./ComputerDevice.vue"
import ComputerHistory from "./ComputerHistory.vue"

const props = defineProps<{
  workspace: WorkspaceDetail
  machine: Machine | null
  sessions: ComputerSession[]
  links: Map<string, ComputerLink>
  canSend: (machineId: string, id: string) => boolean
  answer: (machineId: string, id: string, reply: string) => Promise<void>
  tab: "overview" | "sessions" | "capacity"
  needsInput: boolean
}>()
const emit = defineEmits<{ sessions: []; machine: [id: string]; capacity: [] }>()
const toast = useToast()
const now = useClock(15_000)
const computerColor = useComputerColor()
const machines = computed(() => new Map(props.workspace.machines.map(m => [m.id, m])))
const rows = computed(() => props.sessions.filter(s => props.machine ? s.machineId === props.machine.id : machines.value.has(s.machineId)))
const active = computed(() => rows.value.filter(s => s.status === "running" || s.status === "waiting")
  .sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting")))
const sessionsByMachine = computed(() => {
  const byMachine = new Map<string, ComputerSession[]>()
  for (const session of rows.value) {
    let list = byMachine.get(session.machineId)
    if (!list) byMachine.set(session.machineId, list = [])
    list.push(session)
  }
  return byMachine
})
const tracks = computed(() => props.workspace.machines.map(machine => ({
  machine, ...sessionTrack(sessionsByMachine.value.get(machine.id) ?? [], now.value.getTime()),
})))
const key = (s: ComputerSession) => s.machineId + ":" + s.id
function time(ms: number) {
  const totalMinutes = Math.floor(ms / 60_000)
  const minute = ((totalMinutes % 60) + 60) % 60
  const hour = ((Math.floor(totalMinutes / 60) % 24) + 24) % 24
  return `${hour < 10 ? "0" : ""}${hour}:${minute < 10 ? "0" : ""}${minute}`
}
function duration(s: ComputerSession) {
  const end = s.status === "running" || s.status === "waiting" ? now.value.getTime() : s.updatedAt
  const minutes = Math.floor((end - s.startedAt) / 60_000)
  if (minutes < 1) return "<1m"
  return minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + minutes % 60 + "m"
}

const range = ref<UsageRange>(7)
const day = ref("")
const period = computed({
  get: () => day.value || String(range.value),
  set(value: string) {
    range.value = value === "7" ? 7 : 30
    day.value = ""
  },
})
const agent = ref("")
const status = ref("")
const query = ref("")
const limit = ref(12)
const DAY = 86_400_000
const todayMs = computed(() => Math.floor(now.value.getTime() / DAY) * DAY)
const todayDay = computed(() => utcDay(todayMs.value))
const windowBounds = computed(() => ({ startMs: todayMs.value - (range.value - 1) * DAY, endMs: todayMs.value + DAY }))
const shares = computed(() => {
  const { startMs, endMs } = windowBounds.value
  const counts = (props.machine ? [props.machine] : props.workspace.machines).map(machine => {
    let count = 0
    for (const row of sessionsByMachine.value.get(machine.id) ?? []) {
      if (row.updatedAt >= startMs && row.updatedAt < endMs) count++
    }
    return { machine, count }
  })
  const total = counts.reduce((sum, row) => sum + row.count, 0)
  return counts.map(row => ({ ...row, percent: row.count * 100 / (total || 1) }))
})
const agents = computed(() => [...new Set(rows.value.map(s => s.agent))].sort())
const sortedRows = computed(() => rows.value.toSorted((a, b) => b.updatedAt - a.updatedAt))
const filteredRows = computed(() => {
  let startMs = 0
  let endMs = 0
  if (!props.needsInput) {
    if (day.value) {
      startMs = Date.parse(day.value)
      endMs = startMs + DAY
    } else {
      ({ startMs, endMs } = windowBounds.value)
    }
  }
  return sortedRows.value.filter(s => {
    if (props.needsInput ? s.status !== "waiting" : status.value && s.status !== status.value) return false
    if (agent.value && s.agent !== agent.value) return false
    if (!props.needsInput && !(s.updatedAt >= startMs && s.updatedAt < endMs)) return false
    return true
  })
})
const searchText = computed(() => {
  const machineNames = machines.value
  const index = new Map<ComputerSession, string>()
  for (const s of rows.value) {
    index.set(
      s,
      [
        title(s),
        s.project ?? "",
        s.branch ?? "",
        machineNames.get(s.machineId)?.name ?? "",
        agentName(s.agent),
      ].join("\0").toLowerCase(),
    )
  }
  return index
})
const matches = computed(() => {
  const needle = query.value.trim().toLowerCase()
  if (!needle) return filteredRows.value
  const index = searchText.value
  return filteredRows.value.filter(s => index.get(s)?.includes(needle) ?? false)
})
const visible = computed(() => props.tab === "sessions" ? matches.value.slice(0, limit.value) : active.value)
const selected = ref("")
const detail = computed(() => selected.value ? rows.value.find(s => key(s) === selected.value) : undefined)
const modalTitle = computed(() => {
  const row = detail.value
  if (!row) return ""
  return row.question ? row.title || "Agent question" : title(row)
})
function reset() {
  day.value = agent.value = status.value = query.value = selected.value = ""
  limit.value = 12
}
watch([() => props.machine?.id, () => props.workspace.id, () => [...machines.value.keys()].join(",")], reset)
watch([() => props.needsInput, () => props.tab], ([inbox, tab]) => {
  if (inbox || tab !== "sessions") reset()
})
watch([period, agent, status, query], () => { limit.value = 12 })
function history(date = "", source = "", project = "") {
  reset()
  day.value = date
  agent.value = source
  query.value = project
  emit("sessions")
}
const unreachable = computed(() => (props.machine ? [props.machine] : props.workspace.machines).filter(m => props.links.get(m.id) !== "live"))
const sending = ref(false)
async function reply(row: ComputerSession, answer: string) {
  if (sending.value) return
  sending.value = true
  try {
    await props.answer(row.machineId, row.id, answer)
    toast.add({ title: "Reply sent" })
    selected.value = ""
  } catch (error) {
    toast.add({ title: "Couldn't send your reply", description: (error as Error).message, color: "error" })
  } finally {
    sending.value = false
  }
}
</script>

<template>
  <div class="activity min-w-0">
    <ComputerCapacity v-if="tab === 'capacity'" :machines="workspace.machines" :sessions="rows" @machine="emit('machine', $event)" />
    <template v-else>
      <template v-if="tab === 'sessions'">
        <header class="mb-6 flex flex-wrap items-center justify-between gap-2">
          <h1 class="text-2xl font-semibold tracking-tight text-highlighted">
            {{ needsInput ? 'Needs input' : 'Sessions' }} <span class="text-base font-normal text-muted">{{ matches.length }}</span>
          </h1>
          <select v-if="!needsInput" v-model="period" aria-label="Period" name="period">
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option v-if="day" :value="day">{{ shortDay(day) }}</option>
          </select>
        </header>
        <div v-if="!needsInput && rows.length" class="mb-8">
          <div class="grid gap-5 sm:grid-cols-[1fr_2fr]">
            <div>
              <p class="text-sm text-muted">Running now</p>
              <strong class="text-3xl font-semibold tabular-nums">{{ active.filter(s => s.status === 'running').length }}</strong>
              <p class="mt-1 text-xs text-muted">{{ active.filter(s => s.status === 'waiting').length }} need input</p>
            </div>
            <div>
              <h2 class="mb-2">Sessions by computer</h2>
              <button v-for="m in shares" :key="m.machine.id" type="button" class="flex w-full items-center gap-3 py-1 text-xs hover:underline" @click="emit('machine', m.machine.id)">
                <span class="w-1/3 truncate text-left">{{ m.machine.name }}</span>
                <span class="h-2 flex-1 overflow-hidden rounded-full bg-muted"><span class="block h-full" :style="{ width: m.percent + '%', background: computerColor(m.machine.id) }" /></span>
                <span class="w-8 text-right tabular-nums">{{ m.count }}</span>
              </button>
            </div>
          </div>
          <ComputerHistory :machines="machine ? [machine] : workspace.machines" v-model:range="range" :rows="rows" :now="todayMs" @history="history" />
        </div>
        <section v-if="!machine && !needsInput && rows.length" class="mb-9">
          <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2>Last 24 hours</h2>
            <button type="button" class="flex items-center gap-1 text-xs text-muted hover:underline" @click="emit('capacity')">
              Compare capacity <UiIcon name="i-lucide-arrow-right" />
            </button>
          </div>
          <div class="tracks grid items-center">
            <template v-for="track in tracks" :key="track.machine.id">
              <button type="button" class="flex min-h-12 min-w-0 items-center gap-2 pr-2 text-sm font-medium hover:underline" @click="emit('machine', track.machine.id)">
                <ComputerDevice :icon="track.machine.icon" class="w-9 shrink-0" />
                <span class="truncate">{{ track.machine.name }}</span>
              </button>
              <div class="relative rounded bg-muted ring-1 ring-inset ring-[var(--ui-border)]" :style="{ height: track.lanes * 13 + 3 + 'px' }">
                <button
                  v-for="{ row, lane, left, width } in track.bars" :key="row.id" type="button"
                  :class="['interval absolute rounded-xs hover:z-10 hover:ring-2 hover:ring-inverted', states[row.status].color]"
                  :style="{ top: lane * 13 + 3 + 'px', left: left + '%', width: width + '%' }"
                  :aria-label="[track.machine.name, title(row), time(row.startedAt), states[row.status].label].join(', ')"
                  :title="[time(row.startedAt) + ' UTC', title(row), states[row.status].label].join(' · ')"
                  @click="selected = key(row)"
                />
              </div>
            </template>
            <span class="text-xs text-dimmed">UTC</span>
            <div class="flex justify-between text-xs text-muted">
              <span v-for="hours in [24, 18, 12, 6]" :key="hours">{{ time(now.getTime() - hours * 3_600_000) }}</span>
              <span>Now</span>
            </div>
          </div>
          <div class="mt-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
            <span v-for="state in states" :key="state.label" class="flex items-center gap-1.5">
              <i :class="['size-1.5 rounded-full', state.color]" />{{ state.label }}
            </span>
          </div>
        </section>
        <div class="filters flex flex-wrap gap-2">
          <UiInput v-model="query" type="search" icon="i-lucide-search" aria-label="Search sessions" placeholder="Search sessions" class="flex-1" />
          <select v-model="agent" aria-label="Agent" name="agent">
            <option value="">All agents</option>
            <option v-for="name in agents" :key="name" :value="name">{{ agentName(name) }}</option>
          </select>
          <select v-if="!needsInput" v-model="status" aria-label="Status" name="state">
            <option value="">All states</option>
            <option v-for="(state, id) in states" :key="id" :value="id">{{ state.label }}</option>
          </select>
        </div>
      </template>
      <template v-else>
        <div class="mb-2 flex items-center gap-2">
          <h2>Agents</h2>
          <span v-if="active.length" class="text-xs text-muted">{{ active.filter(s => s.status === 'running').length }} running</span>
        </div>
      </template>

      <template v-for="(row, index) in visible" :key="key(row)">
        <h3 v-if="tab === 'sessions' && (!index || sessionDay(visible[index - 1]!) !== sessionDay(row))" class="pt-6 pb-1 text-xs font-medium text-muted">
          {{ sessionDay(row) === todayDay ? 'Today' : shortDay(sessionDay(row)) }} · UTC
        </h3>
        <button type="button" class="session w-full text-left hover:bg-muted" @click="selected = key(row)">
          <UiIcon
            :name="row.agent === 'claude' ? 'i-simple-icons-claude' : row.agent === 'codex' ? 'i-simple-icons-openai' : 'i-lucide-bot'"
            class="justify-self-center text-xl" :class="{ 'text-action': row.agent === 'claude' }"
          />
          <span class="min-w-0">
            <span class="block truncate text-sm font-medium tracking-tight text-highlighted">{{ title(row) }}</span>
            <span class="block truncate text-xs text-muted">
              {{ [agentName(row.agent), (row.title || row.question) && row.project, !machine && machines.get(row.machineId)?.name].filter(Boolean).join(" · ") }}
            </span>
          </span>
          <span class="flex items-center justify-end gap-1.5 text-xs" :class="{ 'text-muted': row.status !== 'waiting' }">
            <i :class="['size-1.5 rounded-full', states[row.status].color]" />{{ states[row.status].label }}
          </span>
          <span class="text-right text-xs text-muted tabular-nums">{{ tab === 'sessions' ? time(row.updatedAt) + ' · ' : '' }}{{ duration(row) }}</span>
          <UiIcon name="i-lucide-chevron-right" class="text-xs text-dimmed" />
        </button>
      </template>
      <ComputerLinkNote v-if="unreachable.length" class="my-5" :workspace="workspace" :machines="unreachable" :links="links" />
      <div v-if="!visible.length && (rows.length || !unreachable.length)" class="my-5 text-sm text-muted">
        <template v-if="needsInput">{{ query || agent ? "No questions match these filters." : "No agents need input." }}</template>
        <template v-else-if="!rows.length">No sessions.</template>
        <template v-else>{{ tab === "overview" ? "No agents running." : "No sessions match these filters." }}</template>
      </div>
      <UiButton
        v-if="tab === 'sessions' && matches.length > limit" class="mx-auto mt-4 flex" variant="ghost"
        icon="i-lucide-chevron-down" label="Show more sessions" @click="limit += 12"
      />
      <ComputerHistory v-if="machine && tab === 'overview' && rows.length" v-model:range="range" :rows="rows" :now="todayMs" @history="history" />
    </template>

    <UiModal
      :open="!!detail" :title="modalTitle"
      :description="detail ? agentName(detail.agent) + ' · ' + states[detail.status].label : ''"
      @update:open="!$event && (selected = '')"
    >
      <template v-if="detail" #body>
        <dl class="grid grid-cols-[auto_1fr] gap-x-5 gap-y-3 text-sm text-muted">
          <dt>Computer</dt><dd>{{ machines.get(detail.machineId)?.name }}</dd>
          <template v-if="detail.project"><dt>Project</dt><dd>{{ detail.project }}</dd></template>
          <template v-if="detail.branch"><dt>Branch</dt><dd class="font-mono">{{ detail.branch }}</dd></template>
          <dt>Started</dt><dd>{{ shortDay(utcDay(detail.startedAt)) }} · {{ time(detail.startedAt) }} UTC</dd>
          <dt>Duration</dt><dd>{{ duration(detail) }}</dd>
        </dl>
        <div v-if="detail.question" class="mt-6 grid gap-2">
          <p v-if="!canSend(detail.machineId, detail.id)">Pair with <code>everyplace link pair --send</code> to answer.</p>
          <h3 v-if="detail.question.text !== modalTitle" class="text-sm font-medium wrap-anywhere">{{ detail.question.text }}</h3>
          <UiButton
            v-for="choice in detail.question.choices" :key="choice" :label="choice" variant="outline"
            class="h-auto min-h-9 py-2 wrap-anywhere whitespace-normal" :disabled="!canSend(detail.machineId, detail.id) || sending || detail.question.expiresAt <= now.getTime()"
            @click="reply(detail, choice)"
          />
        </div>
      </template>
      <template v-if="detail" #footer>
        <div class="flex flex-wrap justify-end gap-2">
          <UiButton variant="ghost" label="View computer" @click="emit('machine', detail.machineId); selected = ''" />
          <UiButton label="Related sessions" @click="history('', detail.project ? '' : detail.agent, detail.project)" />
        </div>
      </template>
    </UiModal>
  </div>
</template>

<style scoped>
.activity { container-type: inline-size; }
h2 { font-size: var(--text-lg); font-weight: 600; letter-spacing: -.025em; }
select { min-width: 0; max-width: 100%; padding: 8px 12px; border: 1px solid var(--ui-border); background: var(--ui-bg); border-radius: 8px; font-size: var(--text-sm); }
dd { color: var(--ui-text-highlighted); overflow-wrap: anywhere; text-align: right; }
.tracks { grid-template-columns: min(32%, 174px) minmax(0, 1fr); }
.tracks .interval { min-width: 0; min-height: 0; height: 10px; }
.session { display: grid; grid-template-columns: 34px minmax(0, 1fr) auto auto 16px; align-items: center; gap: 12px; min-height: 64px; padding: 12px 0; }
.session + .session { border-top: 1px solid var(--ui-border); }
.session > :nth-child(4) { min-width: 58px; }
@container (width < 550px) {
  .filters > span { flex-basis: 100%; }
  .filters select { flex: 1; }
  .session { grid-template-columns: 26px minmax(0, 1fr) auto; gap: 0 8px; }
  .session > :nth-child(-n+2) { grid-row: span 2; }
  .session > :last-child { display: none; }
  .tracks > button { gap: 4px; font-size: var(--text-xs); }
  .tracks svg { width: 24px; }
  .tracks > div { font-size: var(--text-xs); }
}
</style>
