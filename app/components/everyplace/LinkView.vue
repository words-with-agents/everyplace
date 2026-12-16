<script setup lang="ts">
// The private playground for `everyplace link`: pair this browser with a machine, list its agent sessions,
// watch one live, and see every hop of each request on one time axis.
import PageHeader from "./PageHeader.vue"
import LinkChecks from "./link/LinkChecks.vue"
import LinkMachines from "./link/LinkMachines.vue"
import LinkSessions from "./link/LinkSessions.vue"
import LinkLive from "./link/LinkLive.vue"
import LinkTrace from "./link/LinkTrace.vue"
import type { SessionTarget } from "../../composables/useLinkSession"
import type { SessionItem } from "../../composables/useLinkMachines"

const { machines, selectedId, connection, load } = useLinkMachines()
const traces = useLinkTraces()
const target = ref<SessionTarget | null>(null)
const session = ref<SessionItem | null>(null)

onMounted(() => void load())
watch(selectedId, (id) => {
  if (target.value && target.value.machineId !== id) open(null)
})

function open(next: SessionItem | null) {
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
    <div class="grid gap-x-8 gap-y-10 lg:grid-cols-[minmax(16rem,20rem)_minmax(0,1fr)] 2xl:grid-cols-[20rem_minmax(0,1fr)_minmax(0,26rem)]">
      <div class="flex min-w-0 flex-col gap-10">
        <LinkMachines @trace="showTrace" />
        <LinkSessions v-if="machines.length" :selected="target?.sessionId ?? null" @open="open" @trace="showTrace" />
      </div>
      <LinkLive :target="target" :session="session" @trace="showTrace" />
      <LinkTrace class="lg:col-span-2 2xl:col-span-1" @select="showTrace" />
    </div>
  </div>
</template>
