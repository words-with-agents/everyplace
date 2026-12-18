<script setup lang="ts">
// The read-only live view of one session that Drop frames beside a drop: the stream and nothing else.
// A framed page keeps its own storage, so it pairs from a pasted link and shows nothing before that.
// It tells the parent its height and one state word, never anything from the session. It shows and tells
// nothing until the pairings stored in the frame are read, so a paired frame never reports `unpaired` first.
import { useEventListener, useResizeObserver } from "@vueuse/core"
import { embedOrigins } from "../../../../shared/link-embed"
import { asksById, findSession } from "../../../utils/link-resume"
import type { SessionItem } from "../../../composables/useLinkMachines"
import { holdPairing } from "../../../utils/link-pairing"
import { failureWords, followsNewest, networkAccessNote } from "../../../utils/link-status"
import LinkLive from "./LinkLive.vue"

const { session: query } = useRoute().query
const asked = typeof query === "string" ? query : ""
const { machines, ready, selected, selectedId, pairing, networkAccess, load, forget, request } = useLinkMachines()
const { sessions, cachedAt, error, loading, refresh } = useLinkSessionList()
onMounted(() => void load())

// The list holds the newest sessions only, so an older one is asked for by id before the frame calls it
// gone. A machine too old to know `ids` answers with its list, which leaves the session unfound. A failed
// lookup keeps the frame working until the list refreshes and it asks again.
const looked = ref<{ machineId: string, session: SessionItem | null } | null>(null)
watch([cachedAt, selectedId], async ([at, machineId]) => {
  if (at === null || !machineId || !asksById(asked) || findSession(sessions.value, asked)) return
  const answer = await request<{ sessions: SessionItem[] }>(machineId, "sessions.list", { ids: [asked] }).catch(() => null)
  if (answer && machineId === selectedId.value) looked.value = { machineId, session: findSession(answer.result.sessions, asked) }
}, { immediate: true })
const lookedUp = computed(() => looked.value?.machineId === selectedId.value ? looked.value : null)

const session = computed(() => findSession(sessions.value, asked) ?? lookedUp.value?.session ?? null)
const matchedId = computed(() => session.value ? selectedId.value : null)
const sessionId = computed(() => session.value?.id)
const target = computed(() => matchedId.value && sessionId.value ? { machineId: matchedId.value, sessionId: sessionId.value } : null)
const status = computed(() => selected.value?.status.state)
const state = computed(() => {
  if (!machines.value.length || status.value === "blocked") return "unpaired"
  if (status.value !== "open") return "working"
  if (target.value) return "live"
  return cachedAt.value !== null && !error.value && (lookedUp.value || !asksById(asked)) ? "gone" : "working"
})
const heard = computed(() => {
  const at = selected.value?.lastAnsweredAt
  return at ? `Last update at ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "No update yet"
})

const link = ref("")
const pairingNow = computed(() => Boolean(pairing.value && !pairing.value.failure))
// The browser asks for local network access in its own bubble while pairing waits.
const accessNote = computed(() => pairing.value && (pairingNow.value || networkAccess.value === "denied") ? networkAccessNote(networkAccess.value) : null)
function pair() {
  holdPairing(link.value.trim(), performance.now())
  link.value = ""
}

// The frame scrolls as a whole; it follows the newest message while the reader is at the bottom.
const root = useTemplateRef("root")
const origins = embedOrigins(useRuntimeConfig().public.linkEmbedOrigins)
let pinned = true
let lastTop = 0
useEventListener("scroll", () => {
  const atBottom = innerHeight + scrollY >= document.documentElement.scrollHeight - 32
  pinned = followsNewest({ following: pinned, top: scrollY, lastTop, atBottom })
  lastTop = scrollY
}, { passive: true })
function post() {
  if (pinned) scrollTo({ top: document.documentElement.scrollHeight })
  if (parent === window || !root.value) return
  const message = { type: "everyplace:link-embed", state: state.value, height: Math.ceil(root.value.getBoundingClientRect().height) }
  for (const origin of origins) parent.postMessage(message, origin)
}
useResizeObserver(root, post)
watch(state, post)
</script>

<template>
  <main v-if="ready" ref="root" class="flex flex-col gap-3 p-3 text-sm">
    <template v-if="status === 'blocked' && selected">
      <p role="alert">This pairing no longer works.</p>
      <UiButton size="sm" label="Forget this computer and pair again" @click="forget(selected.id)" />
    </template>
    <form v-else-if="state === 'unpaired'" class="flex flex-col gap-2" @submit.prevent="pair">
      <p class="text-xs text-muted">
        Paste a pairing link to watch this session here. Run <code class="font-mono text-default">everyplace link pair</code> on the computer to get one.
      </p>
      <div class="flex gap-2">
        <UiInput v-model="link" size="sm" class="min-w-0 flex-1" aria-label="Pairing link" placeholder="Pairing link" autocomplete="off" spellcheck="false" />
        <UiButton type="submit" size="sm" label="Pair" :loading="pairingNow" :disabled="!link.trim()" />
      </div>
      <p v-if="accessNote" role="status" class="text-xs">{{ accessNote }}</p>
      <p v-if="pairing?.failure" role="alert" class="text-xs text-error">{{ failureWords(pairing.failure.code, pairing.failure.message) }}</p>
    </form>
    <p v-else-if="state === 'gone'" class="text-muted">This session is no longer on this computer.</p>
    <template v-else>
      <p v-if="status !== 'open'" role="status" class="text-xs text-muted">Working. {{ heard }}. Reconnecting to the computer.</p>
      <LinkLive v-if="target" embedded :target="target" :session="session" />
      <template v-else-if="status === 'open' && error">
        <p role="alert">Could not load the session list.</p>
        <UiButton size="sm" label="Retry" :loading="loading" @click="refresh()" />
      </template>
      <div v-else-if="status === 'open'" class="flex flex-col gap-3" aria-label="Loading the session">
        <UiSkeleton v-for="n in 3" :key="n" class="h-10 w-full" />
      </div>
    </template>
  </main>
</template>
