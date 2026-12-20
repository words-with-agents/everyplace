<script setup lang="ts">
// Connect a computer to a Drop from the browser: pick a paired computer, see which Drop it will read, and sign in.
// The computer does the OAuth work and keeps the secrets. This page only carries an address out and a code back.
import { until } from "@vueuse/core"
import PageHeader from "./PageHeader.vue"
import LinkMachines from "./link/LinkMachines.vue"
import { holdPairing } from "../../utils/link-pairing"
import { DEFAULT_DROP_ORIGIN, parseDropOrigin, pendingConnect, safeAuthorizeUrl, takeReturn, type DropReturn } from "../../utils/drop-connect"
import type { LinkFailure } from "../../composables/useLinkMachines"

interface ConnectedApp { origin: string, enabled: boolean, starts: boolean }
type Phase = "choose" | "finishing" | "done" | "denied" | "lost" | "failed"

const { machines, ready, selectedId, selected, pairing, load, request } = useLinkMachines()
const asked = useRoute().query.origin
const origin = ref(parseDropOrigin(typeof asked === "string" ? asked : ""))
const hostOf = (value: string) => new URL(value).host
const host = computed(() => origin.value ? hostOf(origin.value) : "")
const unusual = computed(() => origin.value !== null && origin.value !== DEFAULT_DROP_ORIGIN)
const label = computed(() => selected.value?.label ?? "this computer")
const allowed = computed(() => selected.value?.scopes.includes("drop") ?? false)

const phase = ref<Phase>("choose")
const starts = ref(false)
const apps = ref<ConnectedApp[] | null>(null)
const readingFailure = ref<LinkFailure | null>(null)
const connecting = ref(false)
const failure = ref<LinkFailure | null>(null)
const result = ref<{ origin: string, starts: boolean } | null>(null)
const link = ref("")
const pairingNow = computed(() => Boolean(pairing.value && !pairing.value.failure))
const state = computed(() => selected.value?.status.state)

function pair() {
  holdPairing(link.value.trim(), performance.now())
  link.value = ""
}

async function lookUp() {
  apps.value = null
  readingFailure.value = null
  const id = selectedId.value
  if (!id || !allowed.value || state.value !== "open") return
  try {
    const { result } = await request<{ apps: ConnectedApp[] }>(id, "connect.status", {})
    if (id === selectedId.value) apps.value = result.apps
  } catch (error) {
    if (id === selectedId.value) readingFailure.value = error as LinkFailure
  }
}
watch([selectedId, allowed, state], lookUp)
const already = computed(() => apps.value?.some(app => app.origin === origin.value && app.enabled) ?? false)

async function connect() {
  const id = selectedId.value
  if (!id || !origin.value) return
  connecting.value = true
  failure.value = null
  try {
    const { result } = await request<{ authorizeUrl: string }>(id, "connect.begin", { origin: origin.value, starts: starts.value })
    const url = safeAuthorizeUrl(result.authorizeUrl, origin.value)
    const stateParam = url && new URL(url).searchParams.get("state")
    if (!url || !stateParam) throw { code: "unsafe_address", message: "The computer returned a sign-in address this page will not open.", traceId: null, host: false } satisfies LinkFailure
    pendingConnect.save({ machineId: id, state: stateParam, origin: origin.value })
    location.assign(url)
  } catch (error) {
    failure.value = error as LinkFailure
    connecting.value = false
  }
}

async function comeBack(back: Exclude<DropReturn, { kind: "none" }>) {
  const pending = pendingConnect.read()
  if (!pending || pending.state !== back.state || !machines.value.some(machine => machine.id === pending.machineId)) {
    pendingConnect.clear()
    phase.value = "lost"
    return
  }
  origin.value = parseDropOrigin(pending.origin)
  selectedId.value = pending.machineId
  phase.value = "finishing"
  try {
    await until(() => machines.value.find(machine => machine.id === pending.machineId)?.status.state)
      .toMatch(value => value === "open" || value === "blocked", { timeout: 30_000, throwOnTimeout: true })
    const { result: answer } = await request<{ status: "connected" | "refused", origin?: string, starts?: boolean }>(
      pending.machineId, "connect.finish", back.kind === "code" ? { state: back.state, code: back.code, iss: back.iss } : { state: back.state, error: "access_denied" })
    result.value = answer.status === "connected" ? { origin: answer.origin!, starts: Boolean(answer.starts) } : null
    phase.value = answer.status === "connected" ? "done" : "denied"
  } catch (error) {
    failure.value = (error as LinkFailure).code ? error as LinkFailure : { code: "not_reached", message: "The computer did not answer.", traceId: null, host: false }
    phase.value = "failed"
  } finally {
    pendingConnect.clear()
  }
}

function again() {
  failure.value = null
  connecting.value = false
  phase.value = "choose"
  void lookUp()
}

onMounted(async () => {
  const back = takeReturn()
  await load()
  if (back.kind !== "none") return comeBack(back)
  // Start on a computer that may connect Drop, if this browser has one.
  if (!allowed.value) selectedId.value = machines.value.find(machine => machine.scopes.includes("drop"))?.id ?? selectedId.value
  void lookUp()
})
</script>

<template>
  <main class="mx-auto flex w-full max-w-xl flex-col gap-6 p-4 text-sm sm:py-10">
    <PageHeader title="Connect to Drop" />

    <template v-if="phase === 'done' && result">
      <section aria-labelledby="drop-done" class="flex flex-col gap-3" role="status">
        <h2 id="drop-done" class="flex items-center gap-2 font-medium text-highlighted"><UiIcon name="i-lucide-check" />Connected</h2>
        <p><strong class="font-medium">{{ label }}</strong> now reads the messages you send your agent from <strong class="font-medium">{{ hostOf(result.origin) }}</strong>. {{ result.starts ? "Drop can start new sessions on it." : "Drop cannot start new sessions on it." }}</p>
        <p><a :href="`${result.origin}/agents`" class="underline underline-offset-4 hover:text-highlighted">Back to Drop</a></p>
      </section>
    </template>

    <section v-else-if="phase === 'denied'" aria-labelledby="drop-denied" class="flex flex-col gap-3" role="status">
      <h2 id="drop-denied" class="font-medium text-highlighted">Not connected</h2>
      <p>Not connected. Nothing changed.</p>
      <div class="flex flex-wrap gap-2">
        <UiButton label="Try again" size="sm" @click="again" />
        <a v-if="origin" :href="`${origin}/agents`" class="self-center underline underline-offset-4 hover:text-highlighted">Back to Drop</a>
      </div>
    </section>

    <section v-else-if="phase === 'lost'" aria-labelledby="drop-lost" class="flex flex-col gap-3" role="alert">
      <h2 id="drop-lost" class="font-medium text-highlighted">This sign-in did not start here</h2>
      <p>This page does not remember starting it, so nothing was connected. Go back to Drop and press Connect with Everyplace again.</p>
    </section>

    <section v-else-if="phase === 'finishing'" aria-labelledby="drop-finishing" class="flex flex-col gap-3" role="status" aria-live="polite">
      <h2 id="drop-finishing" class="flex items-center gap-2 font-medium text-highlighted"><UiIcon name="i-mingcute-loading-line" class="motion-safe:animate-spin" />Finishing the sign-in</h2>
      <p class="text-muted">Handing the sign-in to {{ label }}.</p>
    </section>

    <section v-else-if="phase === 'failed'" aria-labelledby="drop-failed" class="flex flex-col gap-3">
      <h2 id="drop-failed" class="font-medium text-highlighted">Not connected</h2>
      <p role="alert" class="text-error">{{ failure?.message }}</p>
      <div><UiButton label="Start again" size="sm" @click="again" /></div>
    </section>

    <template v-else>
      <p v-if="!origin" role="alert" class="text-error">
        This link does not name a Drop this page can connect to. Open Connect with Everyplace from your Drop's Agents page.
      </p>

      <LinkMachines for-drop />

      <form v-if="ready && !machines.length && !pairingNow" class="flex flex-col gap-2" @submit.prevent="pair">
        <label for="drop-pairing-link" class="text-xs text-muted">Pairing link</label>
        <div class="flex gap-2">
          <UiInput id="drop-pairing-link" v-model="link" size="sm" class="min-w-0 flex-1" placeholder="Pairing link" autocomplete="off" spellcheck="false" />
          <UiButton type="submit" size="sm" label="Pair" :disabled="!link.trim()" />
        </div>
      </form>

      <section v-if="selected && origin" aria-labelledby="drop-connect" class="flex flex-col gap-3">
        <h2 id="drop-connect" class="font-medium text-highlighted">Connect {{ label }}</h2>

        <template v-if="!allowed">
          <p role="status">{{ label }} was paired without permission to connect Drop. On that computer, open your Drop's Agents page and choose Connect with Everyplace, then This computer. Or run this there and open the link it prints in this browser.</p>
          <div class="flex items-center gap-2">
            <code class="min-w-0 flex-1 rounded-md border border-default px-2 py-1.5 font-mono text-xs wrap-anywhere">everyplace link pair --drop</code>
            <UiCopyButton value="everyplace link pair --drop" label="Copy command" icon-only size="sm" variant="outline" />
          </div>
        </template>

        <template v-else>
          <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt class="text-muted">Drop</dt>
            <dd class="font-medium wrap-anywhere text-highlighted">{{ host }}</dd>
            <dt class="text-muted">It can</dt>
            <dd>read the messages you send your agent from this Drop and confirm they arrived.</dd>
          </dl>

          <p v-if="unusual" role="note" class="rounded-lg border border-error p-3 text-error">
            This is not the usual Drop. Whoever runs {{ host }} will be able to send messages to agents on this computer. Connect only if you trust them.
          </p>

          <p v-if="already" role="status" class="text-muted">
            {{ label }} is already connected to {{ host }}. Connecting again replaces its sign-in.
          </p>
          <p v-else-if="readingFailure" role="alert" class="text-xs text-error">{{ readingFailure.message }}</p>

          <label class="flex items-start gap-2">
            <UiCheckbox v-model="starts" class="mt-0.5" :disabled="connecting" />
            <span>
              Let Drop start new sessions on this computer
              <span class="block text-xs text-muted">{{ host }} can request new sessions without further confirmation on this computer. Up to 6 can start per hour.</span>
            </span>
          </label>

          <div class="flex flex-col items-start gap-2">
            <UiButton label="Connect" :loading="connecting" :disabled="state !== 'open'" @click="connect" />
            <p v-if="state !== 'open'" role="status" class="text-xs text-muted">Waiting for {{ label }} to answer.</p>
            <p v-if="failure" role="alert" class="text-xs text-error">{{ failure.message }}</p>
          </div>
        </template>
      </section>
    </template>
  </main>
</template>
