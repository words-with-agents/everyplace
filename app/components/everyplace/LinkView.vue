<script setup lang="ts">
// The private playground for `everyplace link`: pair this browser with a machine, list its agent sessions,
// watch one live, and see every hop of each request on one time axis.
import PageHeader from "./PageHeader.vue"
import LinkChecks from "./link/LinkChecks.vue"
import LinkMachines from "./link/LinkMachines.vue"
import LinkSessions from "./link/LinkSessions.vue"
import LinkLive from "./link/LinkLive.vue"
import LinkResume from "./link/LinkResume.vue"
import LinkTrace from "./link/LinkTrace.vue"
import { findSession } from "../../utils/link-resume"
import type { SessionTarget } from "../../composables/useLinkSession"
import type { SessionItem } from "../../composables/useLinkMachines"

const { machines, selectedId, selected, connection, load } = useLinkMachines()
const traces = useLinkTraces()
const list = useLinkSessionList()
const target = ref<SessionTarget | null>(null)
const session = ref<SessionItem | null>(null)

// `?session=<id>` comes from a link in another app, such as Drop's "Open session". Open it once the machine lists it.
const { session: query } = useRoute().query
const asked = typeof query === "string" ? query : null
const askedSession = computed(() => asked ? findSession(list.sessions.value, asked) : null)
let following = true
watch(askedSession, (next) => {
  // A T3 thread that moves provider continues in another session. Follow it unless the reader opened something else.
  if (following && next && target.value?.sessionId !== next.id) open(next)
}, { immediate: true })

onMounted(() => void load())
watch(selectedId, (id) => {
  if (target.value && target.value.machineId !== id) open(null)
})

function open(next: SessionItem | null) {
  following = !next || next.id === askedSession.value?.id
  session.value = next
  target.value = next && selectedId.value ? { machineId: selectedId.value, sessionId: next.id } : null
}

function showTrace(traceId: string) {
  traces.selectedId.value = traceId
  const item = traces.selected.value
  void traces.load(traceId, connection(item?.machineId ?? selectedId.value))
}
</script>

<template>
  <div class="flex flex-col gap-6 text-sm">
    <PageHeader title="Link" />
    <LinkChecks />
    <LinkResume v-if="asked" :id="asked" :session="askedSession" :machine="selected?.label ?? null" :listed="list.cachedAt.value !== null && !list.loading.value" />
    <div class="grid gap-x-8 gap-y-10 lg:grid-cols-[minmax(16rem,20rem)_minmax(0,1fr)] 2xl:grid-cols-[20rem_minmax(0,1fr)_minmax(0,26rem)]">
      <div class="flex min-w-0 flex-col gap-10">
        <LinkMachines @trace="showTrace" />
        <LinkSessions v-if="machines.length" :list="list" :selected="target?.sessionId ?? null" @open="open" @trace="showTrace" />
      </div>
      <LinkLive :target="target" :session="session" @trace="showTrace" />
      <LinkTrace class="lg:col-span-2 2xl:col-span-1" @select="showTrace" />
    </div>
  </div>
</template>
