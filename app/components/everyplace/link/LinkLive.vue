<script setup lang="ts">
// One session as it happens: the tail first, then each message and tool call as the machine streams it.
import { defineAsyncComponent } from "vue"
import { followsNewest } from "../../../utils/link-status"
import type { SessionTarget } from "../../../composables/useLinkSession"
import type { SessionItem } from "../../../composables/useLinkMachines"
import LinkFailureNote from "./LinkFailureNote.vue"
import LinkLiveRow from "./LinkLiveRow.vue"

const LinkLiveComposer = defineAsyncComponent(() => import("./LinkLiveComposer.vue"))

// `embedded` is the read-only view another site frames: the stream alone, in the frame's own scroll.
const props = defineProps<{ target: SessionTarget | null, session: SessionItem | null, embedded?: boolean }>()
const emit = defineEmits<{ trace: [traceId: string] }>()
const { machines } = useLinkMachines()
const { items: traceItems } = useLinkTraces()
// The machine shares a trace only with the device that started it, so a send from another device gets no link.
let prevTraceIds: string[] = []
let prevTraceSet = new Set<string>()
const ownTraceIds = computed(() => {
  const items = traceItems.value
  if (items.length === prevTraceIds.length && items.every((item, i) => item.id === prevTraceIds[i])) {
    return prevTraceSet
  }
  prevTraceIds = items.map(item => item.id)
  prevTraceSet = new Set(prevTraceIds)
  return prevTraceSet
})
const { transcript, rows, waiting, send } = useLinkSession(toRef(props, "target"))

const DEFAULT_WINDOW = 150
const WINDOW_STEP = 150
const windowSize = ref(DEFAULT_WINDOW)
const hiddenCount = computed(() => Math.max(0, rows.value.items.length - windowSize.value))
const visibleRows = computed(() => {
  const items = rows.value.items
  return items.length > windowSize.value ? items.slice(items.length - windowSize.value) : items
})

const targetKey = computed(() => props.target ? `${props.target.machineId}/${props.target.sessionId}` : "")
// Keep drafts across composer unmounts. Only the keyed composer reads the refs.
const composers = new Map<string, { draft: Ref<string>, sending: Ref<boolean> }>()
const composer = computed(() => {
  const key = targetKey.value
  let state = composers.get(key)
  if (!state) {
    state = { draft: ref(""), sending: ref(false) }
    composers.set(key, state)
  }
  return state
})
const machine = computed(() => machines.value.find(item => item.id === props.target?.machineId) ?? null)
const canSend = computed(() => Boolean(machine.value?.scopes.includes("send") && props.session?.send))
const loading = computed(() => props.target && transcript.value.seq < 0 && !transcript.value.error)

const scroller = useTemplateRef("scroller")
const pinned = ref(true)
const unseen = ref(0)
let lastTop = 0
function onScroll() {
  const el = scroller.value!
  pinned.value = followsNewest({ following: pinned.value, top: el.scrollTop, lastTop, atBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 32 })
  lastTop = el.scrollTop
  if (pinned.value) unseen.value = 0
}
function jump() {
  scroller.value?.scrollTo({ top: scroller.value.scrollHeight })
  unseen.value = 0
}
function pin() {
  pinned.value = true
}
function onTrace(traceId: string) {
  emit("trace", traceId)
}
async function showEarlier() {
  const el = scroller.value
  const prevHeight = el?.scrollHeight ?? 0
  const prevTop = el?.scrollTop ?? 0
  windowSize.value += WINDOW_STEP
  if (!el) return
  await nextTick()
  const delta = el.scrollHeight - prevHeight
  if (delta > 0) {
    el.scrollTop = prevTop + delta
    lastTop = el.scrollTop
  }
}
watch(() => props.target, () => {
  pinned.value = true
  unseen.value = 0
  windowSize.value = DEFAULT_WINDOW
})
watch(() => [rows.value.items.length, waiting.value.length] as const, async ([count], [before]) => {
  if (!pinned.value) {
    unseen.value += Math.max(0, count - before)
    return
  }
  await nextTick()
  scroller.value?.scrollTo({ top: scroller.value.scrollHeight })
}, { flush: "post" })
</script>

<template>
  <section aria-labelledby="link-live" class="flex min-w-0 flex-col gap-3">
    <div v-if="!embedded" class="flex min-w-0 flex-col gap-0.5">
      <h2 id="link-live" class="font-medium text-highlighted">Live</h2>
      <p v-if="session" class="truncate text-xs text-muted">
        <span class="capitalize">{{ session.tool }}</span> · {{ session.t3?.title || session.title || "Untitled session" }}<template v-if="session.folder"> · {{ session.folder }}</template>
      </p>
    </div>

    <p v-if="!target" class="text-muted">Choose a session to watch it live.</p>
    <template v-else>
      <p v-if="transcript.notice" role="status" class="text-xs text-muted">{{ transcript.notice }}</p>
      <LinkFailureNote v-if="transcript.error" :code="transcript.error.code" message="Couldn’t watch this session" :trace-id="transcript.error.traceId" @trace="onTrace" />

      <div class="relative">
        <div
          ref="scroller" class="flex flex-col" :class="embedded ? 'gap-3' : 'h-[min(60dvh,40rem)] gap-4 overflow-y-auto overscroll-contain rounded-lg border border-default p-4'"
          aria-live="polite" aria-relevant="additions" @scroll.passive="onScroll"
        >
          <div v-if="loading" class="flex flex-col gap-3" aria-label="Loading the transcript">
            <UiSkeleton v-for="n in 5" :key="n" class="h-12 w-full" />
          </div>
          <p v-else-if="!rows.items.length && !waiting.length && !transcript.error" class="text-muted">No messages in this session yet.</p>
          <div v-if="hiddenCount > 0" class="flex justify-center">
            <UiButton
              size="sm"
              variant="ghost"
              :label="`Show earlier (${hiddenCount})`"
              @click="showEarlier"
            />
          </div>
          <LinkLiveRow
            v-for="row in visibleRows" :key="`${targetKey}:${row.key}`"
            v-memo="[row, Boolean(row.traceId && ownTraceIds.has(row.traceId))]"
            :row="row" :has-trace="Boolean(row.traceId && ownTraceIds.has(row.traceId))"
            @trace="onTrace"
          />
          <article v-for="item in waiting" :key="item.id" class="flex flex-col gap-1.5" :aria-busy="item.state === 'pending'">
            <header class="flex items-center gap-2 text-xs text-muted">
              <span class="font-medium text-highlighted">You</span>
              <span v-if="item.state === 'pending'">{{ item.via ? `Accepted via ${item.via}, waiting for the transcript` : "Sending" }}</span>
              <button type="button" class="font-mono underline decoration-dotted underline-offset-2 hover:text-default" @click="onTrace(item.traceId)">trace</button>
            </header>
            <p class="whitespace-pre-wrap wrap-anywhere" :class="item.state === 'pending' ? 'text-muted' : ''">{{ item.text }}</p>
            <LinkFailureNote v-if="item.state === 'failed'" :code="item.code ?? 'internal_error'" :message="item.reason ? `Not sent. ${item.reason}` : 'Not sent'" :trace-id="item.traceId" @trace="onTrace" />
          </article>
        </div>
        <UiButton
          v-if="unseen" class="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-sm" size="sm" icon="i-lucide-arrow-down"
          :label="unseen === 1 ? '1 new message' : `${unseen} new messages`" @click="jump"
        />
      </div>

      <LinkLiveComposer v-if="canSend && !embedded" :key="targetKey" :state="composer" :caveat="session?.send?.caveat" :send="send" @sending="pin" />
      <p v-else-if="!embedded && machine && !machine.scopes.includes('send')" class="text-xs text-muted">
        This pairing can only read. To send, pair again with <code class="font-mono text-default">everyplace link pair --send</code>.
      </p>
    </template>
  </section>
</template>
