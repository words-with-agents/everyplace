<script setup lang="ts">
// The read-only live view of one session that Drop frames beside a drop: the stream and nothing else.
// A framed page keeps its own storage, so it pairs from a pasted link and shows nothing before that.
// It tells the parent its height and one state word, never anything from the session.
import { useEventListener, useResizeObserver } from "@vueuse/core"
import { embedOrigins } from "../../../../shared/link-embed"
import { holdPairing } from "../../../utils/link-pairing"
import LinkLive from "./LinkLive.vue"

const { session: query } = useRoute().query
const sessionId = typeof query === "string" ? query : ""
const { machines, selected, pairing, load } = useLinkMachines()
const { sessions, cachedAt } = useLinkSessionList()
onMounted(() => void load())

const session = computed(() => sessions.value.find(item => item.id === sessionId) ?? null)
const target = computed(() => session.value && selected.value ? { machineId: selected.value.id, sessionId } : null)
const state = computed(() => {
  if (!machines.value.length) return "unpaired"
  if (cachedAt.value !== null && !session.value) return "gone"
  return selected.value?.status.state === "open" ? "live" : "working"
})
const heard = computed(() => {
  const at = selected.value?.lastAnsweredAt
  return at ? `Last update at ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "No update yet"
})

const link = ref("")
const pairingNow = computed(() => Boolean(pairing.value && !pairing.value.failure))
function pair() {
  holdPairing(link.value.trim(), performance.now())
  link.value = ""
}

// The frame scrolls as a whole; it follows the newest message while the reader is at the bottom.
const root = useTemplateRef("root")
const origins = embedOrigins(useRuntimeConfig().public.linkEmbedOrigins)
let pinned = true
useEventListener("scroll", () => {
  pinned = innerHeight + scrollY >= document.documentElement.scrollHeight - 32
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
  <main ref="root" class="flex flex-col gap-3 p-3 text-sm">
    <form v-if="state === 'unpaired'" class="flex flex-col gap-2" @submit.prevent="pair">
      <p class="text-xs text-muted">
        Paste a pairing link to watch this session here. Run <code class="font-mono text-default">everyplace link pair</code> on the computer to get one.
      </p>
      <div class="flex gap-2">
        <UiInput v-model="link" size="sm" class="min-w-0 flex-1" aria-label="Pairing link" placeholder="Pairing link" autocomplete="off" spellcheck="false" />
        <UiButton type="submit" size="sm" label="Pair" :loading="pairingNow" :disabled="!link.trim()" />
      </div>
      <p v-if="pairing?.failure" role="alert" class="text-xs text-error">{{ pairing.failure.message }}</p>
    </form>
    <p v-else-if="state === 'gone'" class="text-muted">This session is no longer on this computer.</p>
    <template v-else>
      <p v-if="state === 'working'" role="status" class="text-xs text-muted">Working. {{ heard }}. Reconnecting to the computer.</p>
      <LinkLive v-if="target" embedded :target="target" :session="session" />
      <div v-else-if="state === 'live'" class="flex flex-col gap-3" aria-label="Loading the session">
        <UiSkeleton v-for="n in 3" :key="n" class="h-10 w-full" />
      </div>
    </template>
  </main>
</template>
