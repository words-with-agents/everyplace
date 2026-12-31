<script lang="ts">
const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const KINDS: Record<string, string> = {
  revive: "Revived a session", park: "Parked a session", discharge: "Discharged a session", give_up: "Gave up on a session",
  rotate_account: "Switched account", warm_quota: "Warmed the weekly quota", webhook_run: "Ran a webhook", task_run: "Ran a scheduled task",
}
const ICONS: Record<string, string> = {
  revive: "i-lucide-life-buoy", park: "i-lucide-pause", discharge: "i-lucide-circle-check", give_up: "i-lucide-circle-x",
  rotate_account: "i-lucide-repeat", warm_quota: "i-lucide-flame", webhook_run: "i-lucide-webhook", task_run: "i-lucide-calendar-clock",
}
const CAUSES: Record<string, string> = {
  quota: "out of quota", provider_outage: "provider outage", memory: "low memory", restart: "restart", transient: "transient error",
}
const OUTCOMES: Record<string, string> = { pending: "Running", ok: "Done", failed: "Failed", skipped: "Skipped" }
</script>

<script setup lang="ts">
import { actionsOf, mergeActions, type ActionsAnswer, type ComputerAction } from "../../utils/link-sessions"
import type { WorkspaceDetail } from "../Workspace.vue"
import ActionChart from "./ActionChart.vue"
import ComputerLinkNote from "./ComputerLinkNote.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machineId?: string }>()
const PAGE = 50
const limit = ref(PAGE)
const ids = () => props.machineId ? [props.machineId] : props.workspace.machines.map(m => m.id)
const { live, links, loaded, status, refresh } = useLinkRead<ActionsAnswer>("actions.list", ids, { every: 30_000, params: () => ({ limit: limit.value }) })
const scope = computed(() => new Set(ids()))
function sameAction(a: ComputerAction, b: ComputerAction) {
  return a.machineId === b.machineId
    && a.id === b.id
    && a.at === b.at
    && a.kind === b.kind
    && a.actor === b.actor
    && a.subjectKind === b.subjectKind
    && a.subject === b.subject
    && a.outcome === b.outcome
    && a.cause === b.cause
    && a.parentId === b.parentId
    && a.project === b.project
}

const rows = computed<ComputerAction[]>((previous) => {
  const next = mergeActions(live.value.map(({ answer }) => actionsOf(answer, scope.value)))
  if (previous && previous.length === next.length && next.every((row, i) => sameAction(row, previous[i]!))) {
    return previous
  }
  return next
})
const more = computed(() => limit.value < 200 && live.value.some(({ answer }) => answer.more && answer.computers.some(id => scope.value.has(id))))
const notLive = computed(() => props.workspace.machines.filter(m => ids().includes(m.id) && links.value.get(m.id) !== "live"))
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))

const outcome = ref("")
const kind = ref("")
const cards = computed(() => {
  const byKind = new Map<string, { id: string; count: number; failed: number }>()
  for (const row of rows.value) {
    let card = byKind.get(row.kind)
    if (!card) {
      card = { id: row.kind, count: 0, failed: 0 }
      byKind.set(row.kind, card)
    }
    card.count++
    if (row.outcome === "failed") card.failed++
  }
  return [...byKind.values()]
})
const kinds = computed(() => cards.value.map(card => card.id))
const matches = computed(() => rows.value.filter(row => (!kind.value || row.kind === kind.value) && (!outcome.value || row.outcome === outcome.value)))
watch([kinds, status], ([values, state]) => {
  if (state !== "pending" && !values.includes(kind.value)) kind.value = ""
})
const showAll = ref(false)
watch([kind, outcome, () => props.machineId, () => props.workspace.id, () => JSON.stringify(ids().sort())], () => { showAll.value = false })
const visible = computed(() => showAll.value ? matches.value : matches.value.slice(0, PAGE))
const list = useTemplateRef("list")
async function showMore() {
  showAll.value = true
  await nextTick()
  // The button that had the focus is gone, so continue at the first new row.
  list.value?.querySelectorAll<HTMLElement>("[tabindex]")[PAGE]?.focus()
}

function showOlder() {
  showAll.value = true
  limit.value += PAGE
  void refresh()
}

const title = (row: ComputerAction) => KINDS[row.kind] ?? row.kind
const detail = (row: ComputerAction) => [
  !props.machineId && names.value.get(row.machineId),
  row.project,
  row.cause && `after ${CAUSES[row.cause] ?? row.cause}`,
  `${row.subjectKind} ${row.subject.slice(0, 8)}`,
].filter(Boolean).join(" · ")
</script>

<template>
  <div class="flex flex-col gap-6 text-sm tabular-nums">
    <h1 class="computer-heading">Actions</h1>
    <p class="max-w-[65ch] text-muted">Connected computers report session recovery, account changes, scheduled tasks and webhooks here. Choose an action to filter the activity below.</p>
    <ComputerLinkNote v-if="loaded" what="actions" :workspace="workspace" :machines="notLive" :links="links" />
    <p v-if="!loaded" role="status">Loading actions…</p>
    <p v-else-if="!rows.length" class="text-muted">No actions from live computers in the last 30 days.</p>
    <section v-else>
      <div class="mb-7 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="group" aria-label="Action type">
        <button v-for="card in cards" :key="card.id" type="button" class="rounded-xl border border-default p-4 text-left hover:bg-muted aria-pressed:border-inverted aria-pressed:bg-muted"
          :aria-pressed="kind === card.id" @click="kind = kind === card.id ? '' : card.id">
          <span class="flex items-center gap-2 font-medium"><UiIcon :name="ICONS[card.id] ?? 'i-lucide-zap'" />{{ KINDS[card.id] ?? card.id }}</span>
          <span class="mt-2 block text-xs text-muted">{{ card.count }} reported · {{ card.failed }} failed</span>
        </button>
      </div>
      <div class="mb-6 flex flex-wrap items-center gap-2">
        <h2 class="mr-auto text-base font-semibold">Last 24 hours</h2>
        <UiButton v-if="kind" size="sm" label="All actions" variant="ghost" @click="kind = ''" />
        <select v-model="outcome" aria-label="Outcome" class="rounded-lg border border-default bg-default p-2">
          <option value="">All outcomes</option>
          <option v-for="(label, id) in OUTCOMES" :key="id" :value="id">{{ label }}</option>
        </select>
      </div>
      <ActionChart :rows="matches" :partial="notLive.length > 0 || live.some(({ answer }) => answer.more)" class="mb-6" />
      <h2 class="mb-2 text-base font-semibold">Activity <span class="text-xs font-normal text-muted">{{ matches.length }} of {{ rows.length }} loaded · Last 30 days</span></h2>
      <p v-if="!matches.length" class="text-muted">No loaded actions match these filters.</p>
      <div ref="list">
        <div v-for="row in visible" :key="`${row.machineId}:${row.id}`" tabindex="-1" class="flex flex-wrap justify-between gap-2 border-b border-default py-2.5">
          <div class="min-w-0">
            <p class="truncate font-medium">{{ title(row) }}</p>
            <p class="text-xs wrap-anywhere text-muted">{{ detail(row) }}</p>
          </div>
          <div class="shrink-0 text-right">
            <p :class="row.outcome === 'failed' && 'font-medium'">{{ OUTCOMES[row.outcome] ?? row.outcome }}</p>
            <p class="text-xs text-muted">{{ TIMESTAMP_FORMAT.format(row.at) }}</p>
          </div>
        </div>
      </div>
      <UiButton v-if="visible.length < matches.length" class="mt-2" variant="ghost" icon="i-lucide-chevron-down" :label="`Show ${matches.length - PAGE} more`" @click="showMore" />
      <UiButton v-else-if="more" class="mt-3" variant="outline" label="Show older" @click="showOlder()" />
    </section>
  </div>
</template>
