<script setup lang="ts">
// One session as it happens: the tail first, then each message and tool call as the machine streams it.
import { followsNewest } from "../../../utils/link-status"
import { clip, toolSummary, transcriptRows } from "../../../utils/link-transcript"
import type { SessionTarget } from "../../../composables/useLinkSession"
import type { SessionItem } from "../../../composables/useLinkMachines"
import LinkFailureNote from "./LinkFailureNote.vue"

// `embedded` is the read-only view another site frames: the stream alone, in the frame's own scroll.
const props = defineProps<{ target: SessionTarget | null, session: SessionItem | null, embedded?: boolean }>()
const emit = defineEmits<{ trace: [traceId: string] }>()
const { machines } = useLinkMachines()
const { items: traceItems } = useLinkTraces()
// The machine shares a trace only with the device that started it, so a send from another device gets no link.
const ownTrace = (traceId: string) => traceItems.value.some(item => item.id === traceId)
const { transcript, waiting, send } = useLinkSession(toRef(props, "target"))

const machine = computed(() => machines.value.find(item => item.id === props.target?.machineId) ?? null)
const canSend = computed(() => Boolean(machine.value?.scopes.includes("send") && props.session?.send))
const rows = computed(() => transcriptRows(transcript.value.entries))
const loading = computed(() => props.target && transcript.value.seq < 0 && !transcript.value.error)
const expanded = ref(new Set<string>())
const toggle = (key: string) => {
  const next = new Set(expanded.value)
  if (!next.delete(key)) next.add(key)
  expanded.value = next
}
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
const who = (role: string) => role === "user" ? "User" : role === "assistant" ? "Agent" : role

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
watch(() => props.target, () => {
  pinned.value = true
  unseen.value = 0
  expanded.value = new Set()
})
watch(() => [rows.value.length, waiting.value.length] as const, async ([count], [before]) => {
  if (!pinned.value) {
    unseen.value += Math.max(0, count - before)
    return
  }
  await nextTick()
  scroller.value?.scrollTo({ top: scroller.value.scrollHeight })
}, { flush: "post" })

const draft = ref("")
const sending = ref(false)
async function submit() {
  const text = draft.value.trim()
  if (!text || sending.value) return
  draft.value = ""
  sending.value = true
  pinned.value = true
  const failure = await send(text)
  sending.value = false
  if (failure && !draft.value) draft.value = text
}
function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void submit()
}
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
      <LinkFailureNote v-if="transcript.error" :code="transcript.error.code" message="Couldn’t watch this session" :trace-id="transcript.error.traceId" @trace="emit('trace', $event)" />

      <div class="relative">
        <div
          ref="scroller" class="flex flex-col" :class="embedded ? 'gap-3' : 'h-[min(60dvh,40rem)] gap-4 overflow-y-auto overscroll-contain rounded-lg border border-default p-4'"
          aria-live="polite" aria-relevant="additions" @scroll.passive="onScroll"
        >
          <div v-if="loading" class="flex flex-col gap-3" aria-label="Loading the transcript">
            <UiSkeleton v-for="n in 5" :key="n" class="h-12 w-full" />
          </div>
          <p v-else-if="!rows.length && !waiting.length && !transcript.error" class="text-muted">No messages in this session yet.</p>
          <article v-for="row in rows" :key="row.key" class="flex flex-col gap-1.5">
            <header class="flex items-center gap-2 text-xs text-muted">
              <span class="font-medium" :class="row.role === 'user' ? 'text-highlighted' : ''">{{ who(row.role) }}</span>
              <time :datetime="new Date(row.at).toISOString()" class="tabular-nums">{{ time(row.at) }}</time>
              <button v-if="row.traceId && ownTrace(row.traceId)" type="button" class="font-mono underline decoration-dotted underline-offset-2 hover:text-default" @click="emit('trace', row.traceId)">trace</button>
            </header>
            <template v-if="row.text">
              <p class="whitespace-pre-wrap wrap-anywhere">{{ expanded.has(row.key) ? row.text : clip(row.text, 1200, 16).short }}</p>
              <button v-if="clip(row.text, 1200, 16).cut" type="button" class="self-start text-xs text-muted underline underline-offset-2 hover:text-default" @click="toggle(row.key)">
                {{ expanded.has(row.key) ? "Show less" : "Show all" }}
              </button>
            </template>
            <details v-for="tool in row.tools" :key="tool.id" class="group rounded-md bg-muted text-xs">
              <summary class="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5 [&::-webkit-details-marker]:hidden">
                <UiIcon name="i-lucide-chevron-right" class="shrink-0 text-dimmed transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none" />
                <span class="shrink-0 font-mono font-medium">{{ tool.name }}</span>
                <span class="min-w-0 truncate font-mono text-muted">{{ toolSummary(tool.input) }}</span>
                <UiIcon v-if="tool.result?.error" name="i-lucide-circle-alert" class="ms-auto shrink-0 text-error" aria-label="Failed" />
              </summary>
              <div class="flex flex-col gap-2 border-t border-default px-2 py-2">
                <pre class="font-mono whitespace-pre-wrap wrap-anywhere text-muted">{{ tool.input }}</pre>
                <template v-if="tool.result">
                  <pre class="font-mono whitespace-pre-wrap wrap-anywhere" :class="tool.result.error && 'text-error'">{{ expanded.has(tool.id) ? tool.result.text : clip(tool.result.text).short }}</pre>
                  <button v-if="clip(tool.result.text).cut" type="button" class="self-start text-muted underline underline-offset-2 hover:text-default" @click="toggle(tool.id)">
                    {{ expanded.has(tool.id) ? "Show less" : "Show the whole result" }}
                  </button>
                </template>
                <p v-else class="text-muted">No result yet.</p>
              </div>
            </details>
          </article>
          <article v-for="item in waiting" :key="item.id" class="flex flex-col gap-1.5" :aria-busy="item.state === 'pending'">
            <header class="flex items-center gap-2 text-xs text-muted">
              <span class="font-medium text-highlighted">You</span>
              <span v-if="item.state === 'pending'">{{ item.via ? `Accepted via ${item.via}, waiting for the transcript` : "Sending" }}</span>
              <button type="button" class="font-mono underline decoration-dotted underline-offset-2 hover:text-default" @click="emit('trace', item.traceId)">trace</button>
            </header>
            <p class="whitespace-pre-wrap wrap-anywhere" :class="item.state === 'pending' ? 'text-muted' : ''">{{ item.text }}</p>
            <LinkFailureNote v-if="item.state === 'failed'" :code="item.code ?? 'internal_error'" :message="item.reason ? `Not sent. ${item.reason}` : 'Not sent'" :trace-id="item.traceId" @trace="emit('trace', $event)" />
          </article>
        </div>
        <UiButton
          v-if="unseen" class="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-sm" size="sm" icon="i-lucide-arrow-down"
          :label="unseen === 1 ? '1 new message' : `${unseen} new messages`" @click="jump"
        />
      </div>

      <form v-if="canSend && !embedded" class="flex flex-col gap-2" @submit.prevent="submit">
        <p v-if="session?.send?.caveat === 'open-elsewhere'" class="text-xs text-muted">A terminal that has this session open will not show the message.</p>
        <div class="flex items-end gap-2">
          <UiTextarea v-model="draft" class="min-h-10 flex-1" :rows="1" autoresize aria-label="Message to the session" placeholder="Message the agent. Enter sends, Shift+Enter adds a line." @keydown="onKeydown" />
          <UiButton type="submit" icon="i-lucide-send-horizontal" label="Send" :loading="sending" :disabled="!draft.trim()" />
        </div>
      </form>
      <p v-else-if="!embedded && machine && !machine.scopes.includes('send')" class="text-xs text-muted">
        This pairing can only read. To send, pair again with <code class="font-mono text-default">everyplace link pair --send</code>.
      </p>
    </template>
  </section>
</template>
