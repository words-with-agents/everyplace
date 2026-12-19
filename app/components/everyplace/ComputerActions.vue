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
import LoadError from "./LoadError.vue"
import { useDocumentVisibility, useIntervalFn } from "@vueuse/core"
import type { WorkspaceDetail } from "../Workspace.vue"

interface ActionRow {
  machineId: string; id: string; at: number; kind: string; actor: string; subjectKind: string; subject: string
  cause: string | null; outcome: string; parentId: string | null; project: string | null
}
interface ActionPage { actions: ActionRow[]; nextCursor: string | null }

const props = defineProps<{ workspace: WorkspaceDetail; machineId?: string }>()
const query = computed(() => ({ machineId: props.machineId }))
const { data, error, refresh, status } = useLazyFetch<ActionPage>(`/api/workspaces/${props.workspace.id}/actions`, { server: false, deep: false, query })
const older = ref<ActionRow[]>([])
const cursor = ref<string | null>(null)
const loadingOlder = ref(false)
const olderError = ref(false)
const rows = computed(() => [...(data.value?.actions ?? []), ...older.value])
const more = computed(() => (older.value.length ? cursor.value : data.value?.nextCursor) ?? null)
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))

watch(data, () => { older.value = []; cursor.value = null })
async function loadOlder() {
  const newest = data.value
  loadingOlder.value = true
  olderError.value = false
  try {
    const page = await $fetch<ActionPage>(`/api/workspaces/${props.workspace.id}/actions`, { query: { machineId: props.machineId, before: more.value } })
    // A poll or another computer replaced the list this page continues.
    if (data.value !== newest) return
    older.value.push(...page.actions)
    cursor.value = page.nextCursor
  } catch {
    olderError.value = true
  } finally {
    loadingOlder.value = false
  }
}

const visibility = useDocumentVisibility()
function poll() {
  if (visibility.value === "visible" && status.value !== "pending" && !older.value.length) void refresh()
}
watch(visibility, poll)
useIntervalFn(poll, 30_000)

const title = (row: ActionRow) => KINDS[row.kind] ?? row.kind
const detail = (row: ActionRow) => [
  !props.machineId && names.value.get(row.machineId),
  row.project,
  row.cause && `after ${CAUSES[row.cause] ?? row.cause}`,
  `${row.subjectKind} ${row.subject.slice(0, 8)}`,
].filter(Boolean).join(" · ")
</script>

<template>
  <div class="flex flex-col gap-6 text-sm tabular-nums">
    <h1 class="computer-heading">Actions</h1>
    <LoadError v-if="error && !data" title="Actions unavailable" label="Retry actions" :loading="status === 'pending'" @retry="refresh()" />
    <p v-else-if="!data" role="status">Loading actions…</p>
    <p v-else-if="!rows.length" class="text-muted">
      No actions shared yet. They appear after the next sync on a paired computer. If you turned sharing off there, run <code>everyplace sync --share-actions</code>.
    </p>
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
      <p v-if="olderError" role="alert" class="mt-3 text-xs text-muted">Couldn't load older actions.</p>
      <UiButton v-if="more" class="mt-3" variant="outline" label="Show older" :loading="loadingOlder" @click="loadOlder()" />
    </section>
  </div>
</template>
