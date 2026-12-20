<script lang="ts">
const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
const KINDS: Record<string, string> = {
  revive: "Revived a session", park: "Parked a session", discharge: "Discharged a session", give_up: "Gave up on a session",
  rotate_account: "Switched account", warm_quota: "Warmed the weekly quota", webhook_run: "Ran a webhook", task_run: "Ran a scheduled task",
}
const CAUSES: Record<string, string> = {
  quota: "out of quota", provider_outage: "provider outage", memory: "low memory", restart: "restart", transient: "transient error",
}
const OUTCOMES: Record<string, string> = { pending: "Running", ok: "Done", failed: "Failed", skipped: "Skipped" }
</script>

<script setup lang="ts">
import { actionsOf, mergeActions, type ActionsAnswer, type ComputerAction } from "../../utils/link-sessions"
import type { WorkspaceDetail } from "../Workspace.vue"
import ComputerLinkNote from "./ComputerLinkNote.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machineId?: string }>()
const PAGE = 50
const limit = ref(PAGE)
const ids = () => props.machineId ? [props.machineId] : props.workspace.machines.map(m => m.id)
const { live, links, loaded, refresh } = useLinkRead<ActionsAnswer>("actions.list", ids, { every: 30_000, params: () => ({ limit: limit.value }) })
const scope = computed(() => new Set(ids()))
const rows = computed(() => {
  return mergeActions(live.value.map(({ answer }) => actionsOf(answer, scope.value)))
})
const more = computed(() => limit.value < 200 && live.value.some(({ answer }) => answer.more && answer.computers.some(id => scope.value.has(id))))
const notLive = computed(() => props.workspace.machines.filter(m => ids().includes(m.id) && links.value.get(m.id) !== "live"))
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))

function showOlder() {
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
    <ComputerLinkNote v-if="loaded" what="actions" :workspace="workspace" :machines="notLive" :links="links" />
    <p v-if="!loaded" role="status">Loading actions…</p>
    <p v-else-if="!rows.length" class="text-muted">No actions from live computers in the last 30 days.</p>
    <section v-else>
      <div v-for="row in rows" :key="`${row.machineId}:${row.id}`" class="flex flex-wrap justify-between gap-2 border-b border-default py-2.5">
        <div class="min-w-0">
          <p class="truncate font-medium">{{ title(row) }}</p>
          <p class="text-xs wrap-anywhere text-muted">{{ detail(row) }}</p>
        </div>
        <div class="shrink-0 text-right">
          <p :class="row.outcome === 'failed' && 'font-medium'">{{ OUTCOMES[row.outcome] ?? row.outcome }}</p>
          <p class="text-xs text-muted">{{ TIMESTAMP_FORMAT.format(row.at) }}</p>
        </div>
      </div>
      <UiButton v-if="more" class="mt-3" variant="outline" label="Show older" @click="showOlder()" />
    </section>
  </div>
</template>
