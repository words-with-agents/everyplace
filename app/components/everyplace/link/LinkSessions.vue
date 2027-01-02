<script setup lang="ts">
// The selected machine's agent sessions, newest first, as the page lists them. Choosing one opens it in Live.
import { formatTimeAgo } from "@vueuse/core"
import type { SessionItem } from "../../../composables/useLinkMachines"
import LinkFailureNote from "./LinkFailureNote.vue"

const props = defineProps<{ selected: string | null, list: ReturnType<typeof useLinkSessionList> }>()
const emit = defineEmits<{ open: [session: SessionItem], trace: [traceId: string] }>()
const { sessions, cachedAt, loading, error, stale, refresh } = props.list
const clock = useClock(5000)
const isStale = computed(() => stale(clock.value.getTime()))
// Relative times change by the minute.
const now = useClock(60_000)
const ago = (at: number) => formatTimeAgo(new Date(at), { max: "week" }, now.value)
const filter = ref("")
// A search word has no line break, so it can't match across two fields.
const indexed = computed(() => sessions.value.map(session => ({
  session, search: [session.title, session.folder, session.tool, session.t3?.title].filter(Boolean).join("\n").toLowerCase(),
})))
const shown = computed(() => {
  const words = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return sessions.value
  return indexed.value.filter(({ search }) => words.every(word => search.includes(word))).map(({ session }) => session)
})
const folderName = (folder: string) => folder.split("/").filter(Boolean).at(-1) ?? folder
</script>

<template>
  <section aria-labelledby="link-sessions" class="flex flex-col gap-3">
    <div class="flex items-center justify-between gap-2">
      <h2 id="link-sessions" class="font-medium text-highlighted">Sessions</h2>
      <div class="flex items-center gap-2 text-xs text-muted">
        <span v-if="cachedAt" :class="isStale && 'text-error'">{{ isStale ? "Stale, listed" : "Listed" }} {{ ago(cachedAt) }}</span>
        <UiButton size="sm" variant="ghost" icon="i-lucide-refresh-cw" aria-label="Refresh sessions" :loading="loading" @click="refresh" />
      </div>
    </div>
    <UiInput v-model="filter" size="sm" icon="i-lucide-search" placeholder="Filter by title, folder or tool" aria-label="Filter sessions" autocomplete="off" spellcheck="false" />
    <LinkFailureNote v-if="error" :code="error.code" message="Couldn’t list sessions" :trace-id="error.traceId" @trace="emit('trace', $event)" />
    <div v-if="loading && !sessions.length" class="flex flex-col gap-2" aria-label="Loading sessions">
      <UiSkeleton v-for="n in 4" :key="n" class="h-10 w-full" />
    </div>
    <p v-else-if="!sessions.length && !error && cachedAt" class="text-xs text-muted">No agent sessions in the last week on this machine.</p>
    <p v-else-if="sessions.length && !shown.length" class="text-xs text-muted">No session matches “{{ filter }}”.</p>
    <ul v-if="shown.length" class="-mx-2 flex max-h-[28rem] flex-col overflow-y-auto">
      <li v-for="session in shown" :key="session.id" v-memo="[session, selected === session.id, now]">
        <button
          type="button" class="flex w-full flex-col gap-0.5 rounded-md px-2 py-2 text-left hover:bg-muted focus-visible:outline-2 focus-visible:outline-(--ui-border-inverted)"
          :class="selected === session.id && 'bg-muted'" :aria-current="selected === session.id || undefined" @click="emit('open', session)"
        >
          <span class="truncate" :class="selected === session.id && 'text-highlighted'">{{ session.t3?.title || session.title || "Untitled session" }}</span>
          <span class="flex min-w-0 items-center gap-x-2 text-xs text-muted">
            <span class="shrink-0 capitalize">{{ session.tool }}</span>
            <span v-if="session.folder" class="min-w-0 truncate" :title="session.folder">{{ folderName(session.folder) }}</span>
            <span class="ms-auto shrink-0 tabular-nums">{{ ago(session.lastActivity) }}</span>
          </span>
          <span v-if="session.t3 || session.send" class="flex gap-1">
            <UiBadge v-if="session.t3" label="T3 Code" size="sm" />
            <UiBadge v-if="session.send" :label="`Send via ${session.send.via}`" size="sm" />
          </span>
        </button>
      </li>
    </ul>
  </section>
</template>
