<script lang="ts">
const DAY_FORMAT = new Intl.DateTimeFormat("en", { weekday: "long", month: "short", day: "numeric" })
const TIME_FORMAT = new Intl.DateTimeFormat("en", { hour: "2-digit", minute: "2-digit" })
const MAX_DAY_CACHE = 4096
const dayCache = new Map<number, string>()
const timeCache = Array.from<string | undefined>({ length: 1440 })

function formatDay(at: number) {
  const date = new Date(at)
  const key = date.getFullYear() * 512 + date.getMonth() * 32 + date.getDate()
  let formatted = dayCache.get(key)
  if (formatted === undefined) {
    formatted = DAY_FORMAT.format(date)
    if (dayCache.size >= MAX_DAY_CACHE) dayCache.clear()
    dayCache.set(key, formatted)
  }
  return formatted
}

function formatTime(at: number) {
  const date = new Date(at)
  const slot = date.getHours() * 60 + date.getMinutes()
  let formatted = timeCache[slot]
  if (formatted === undefined) {
    formatted = TIME_FORMAT.format(date)
    timeCache[slot] = formatted
  }
  return formatted
}

export interface HistoryListFilters {
  area?: HistoryArea
  subject?: string
  machineId?: string
  actor?: "owner" | "agent" | "machine" | "system"
  from?: number
  to?: number
  q?: string
}
</script>

<script setup lang="ts">
import type { HistoryArea, HistoryEntry } from "../../../shared/history/types"
import type { HistoryPage } from "../../../server/utils/history"
import type { WorkspaceDetail } from "../Workspace.vue"
import { agentName } from "../../utils/computer-sessions"
import HistoryRow from "./HistoryRow.vue"
import LoadError from "./LoadError.vue"

const props = defineProps<{ workspace: WorkspaceDetail; filters: HistoryListFilters; limit?: number; compact?: boolean }>()
const emit = defineEmits<{ usage: [usage: HistoryPage["usage"]] }>()

const entries = shallowRef<HistoryEntry[]>([])
const next = ref<string | null>(null)
const status = ref<"pending" | "success" | "error">("pending")
// Each row reads only its own ID, so opening one leaves the list and the other rows alone.
const open = shallowReactive(new Set<string>())

let request = 0
async function load(before?: string) {
  const id = ++request
  status.value = "pending"
  const query = Object.fromEntries(Object.entries({ ...props.filters, before, limit: props.limit ?? 50 }).filter(([, value]) => value !== undefined && value !== ""))
  try {
    const page = await $fetch<HistoryPage>(`/api/workspaces/${props.workspace.id}/history`, { query })
    if (id !== request) return
    entries.value = before ? [...entries.value, ...page.entries] : page.entries
    next.value = page.next
    status.value = "success"
    emit("usage", page.usage)
  } catch {
    if (id === request) status.value = "error"
  }
}
const paged = ref(false)
watch([() => props.workspace.id, () => JSON.stringify(props.filters)], () => {
  paged.value = false
  entries.value = []
  next.value = null
  void load()
}, { immediate: true })

const machines = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))
const items = computed(() => new Set(props.workspace.items.map(i => i.id)))

function actorName(actor: string) {
  if (actor === "owner") return "You"
  if (actor === "system") return "Everyplace"
  const sep = actor.indexOf(":")
  const kind = sep < 0 ? actor : actor.slice(0, sep)
  const id = sep < 0 ? "" : actor.slice(sep + 1)
  if (kind === "machine") return machines.value.get(id) ?? "A computer"
  return agentName(id)
}
// An event outlives what it names. Items and computers can be checked against the workspace.
function removed(subject: string | null) {
  if (!subject) return false
  const sep = subject.indexOf(":")
  const kind = sep < 0 ? subject : subject.slice(0, sep)
  const id = sep < 0 ? "" : subject.slice(sep + 1)
  if (kind === "item") return !items.value.has(id)
  if (kind === "machine") return !machines.value.has(id)
  return false
}

const days = computed(() => {
  const groups: { day: string; entries: HistoryEntry[] }[] = []
  for (const entry of entries.value) {
    const day = formatDay(entry.at)
    if (groups.at(-1)?.day !== day) groups.push({ day, entries: [] })
    groups.at(-1)!.entries.push(entry)
  }
  return groups
})

function toggle(id: string) {
  if (!open.delete(id)) open.add(id)
}

defineExpose({ refresh: () => load(), entries, status, paged })
</script>

<template>
  <div class="text-sm tabular-nums">
    <LoadError v-if="status === 'error' && !entries.length" title="History unavailable" label="Retry" @retry="load()" />
    <p v-else-if="status === 'pending' && !entries.length" role="status" class="text-muted">Loading…</p>
    <p v-else-if="!entries.length" class="text-muted">Nothing recorded yet.</p>
    <template v-else>
      <p v-if="status === 'error'" role="alert" class="text-error">
        {{ paged ? "Couldn’t load older events. Try Show older again." : "Refresh failed. Events may be out of date." }}
      </p>
      <section v-for="group in days" :key="group.day" class="mb-5">
        <h2 class="pb-1 text-xs font-medium text-muted">{{ group.day }}</h2>
        <ul>
          <HistoryRow
            v-for="entry in group.entries" :key="entry.id" :entry="entry" :open="open" :compact="compact" :time="formatTime(entry.at)"
            :actor="actorName(entry.actor)" :machine="entry.machineId ? machines.get(entry.machineId) : undefined" :removed="removed(entry.subject)" @toggle="toggle"
          />
        </ul>
      </section>
      <UiButton v-if="next" variant="outline" label="Show older" :loading="status === 'pending'" @click="paged = true; load(next)" />
    </template>
  </div>
</template>
