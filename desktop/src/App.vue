<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from "vue"
import { ArrowUpRight, CircleAlert, RefreshCw, Settings2, X } from "@lucide/vue"
import mark from "../../public/favicon.svg"
import { HOSTED_ORIGIN } from "../../cli/src/origin.mjs"
import { groups, reportStale } from "./model.mjs"
import Provider from "./Provider.vue"

const api = window.quota
const report = shallowRef()
const now = ref(Date.now())
const server = ref(HOSTED_ORIGIN)
const key = ref("")
const settings = ref(false)
const confirming = ref(false)
const disconnect = ref()
const cancel = ref()
const busy = ref(false)
const warning = ref("")
const field = ref("")
const setup = computed(() => ["disconnected", "unauthorized"].includes(report.value?.status))
const providers = computed(() => groups(report.value, now.value))
const connected = computed(() => report.value && !setup.value && report.value.status !== "loading")
const loading = computed(() => !report.value || report.value.status === "loading")
const status = computed(() => {
  if (loading.value) return warning.value || "Loading quotas…"
  if (busy.value) return "Refreshing…"
  if (warning.value) return warning.value
  const updated = report.value.updatedAt
  return updated && reportStale(updated, now.value) ? "Out of date · " + Math.floor((now.value - updated) / 60_000) + "m" : ""
})

function clearError() {
  field.value = ""
  warning.value = ""
}

function receive(state) {
  if (state.status === "loading" && report.value) return
  now.value = Date.now()
  report.value = state
  warning.value = state.error
  field.value = state.field ?? ""
  if (setup.value) {
    settings.value = false
    confirming.value = false
  } else key.value = ""
}

async function run(operation) {
  if (busy.value) return
  busy.value = true
  clearError()
  try {
    receive(await operation())
  } catch {
    warning.value = "Couldn’t update the connection. Try again."
  } finally {
    busy.value = false
  }
}

async function retry(operation, { currentTarget, detail }) {
  await run(operation)
  if (detail === 0 && !currentTarget.isConnected && document.activeElement === document.body)
    document.querySelector(".icon")?.focus()
}

async function open() {
  try {
    await api.openEveryplace(setup.value ? server.value : report.value.server)
  } catch {
    if (setup.value) field.value = "server"
    warning.value = "Couldn’t open Everyplace. Check the address."
  }
}

async function confirmDisconnect(value) {
  confirming.value = value
  await nextTick()
  const target = value ? cancel : disconnect
  target.value?.focus()
}

let timer
function syncClock() {
  if (document.hidden) {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    confirming.value = false
    return
  }
  now.value = Date.now()
  if (!timer) timer = setInterval(() => { now.value = Date.now() }, 10_000)
}
watch([setup, field, busy], ([isSetup, invalid, pending], [wasSetup]) => {
  if (pending && isSetup) return
  if (invalid) document.getElementById(invalid)?.focus()
  else if (isSetup && document.activeElement === document.body && !matchMedia("(pointer: coarse)").matches)
    document.getElementById("key")?.focus()
  else if (!isSetup && wasSetup)
    document.querySelector(".icon")?.focus()
}, { flush: "post" })
const unsubscribe = api.onChange(receive)
const stopRefresh = api.onRefresh(() => {
  if (connected.value) run(api.refresh)
})
syncClock()
document.addEventListener("visibilitychange", syncClock)
onMounted(async () => {
  await run(api.get)
  if (report.value?.server) server.value = report.value.server
})
onUnmounted(() => {
  unsubscribe()
  stopRefresh()
  if (timer) clearInterval(timer)
  document.removeEventListener("visibilitychange", syncClock)
})
</script>

<template>
  <header>
    <h1><img :src="mark" alt="" width="21" height="21">Everyplace</h1>
    <template v-if="connected">
      <button v-if="!settings" class="icon" aria-label="Refresh quotas" :aria-disabled="busy" @click="run(api.refresh)">
        <RefreshCw :class="{ spinning: busy }" />
      </button>
      <button class="icon" :aria-label="settings ? 'Close settings' : 'Settings'" :aria-pressed="settings" @click="settings = !settings; confirming = false">
        <X v-if="settings" /><Settings2 v-else />
      </button>
    </template>
  </header>

  <main>
    <div v-if="loading" class="page">
      <button v-if="warning" class="outline" @click="retry(api.get, $event)">Try again</button>
    </div>
    <form v-else-if="setup" class="page" @input="clearError" @submit.prevent="run(() => api.connect(server, key))">
      <h2>Connect your workspace</h2>
      <label>Everyplace address
        <input id="server" v-model.trim="server" type="url" required spellcheck="false" :disabled="busy"
          :aria-invalid="field === 'server'" :aria-describedby="field === 'server' ? 'server-error' : undefined" @input="key = ''">
      </label>
      <p v-if="field === 'server'" id="server-error" class="notice" role="alert">{{ warning }}</p>
      <p>Sign in and choose a workspace. Under Teleproxy settings, copy the key from Read-only API.</p>
      <button type="button" class="link" @click="open">Open Teleproxy <ArrowUpRight /></button>
      <label>Read-only key
        <input id="key" v-model.trim="key" type="password" placeholder="epq_…" required autocomplete="off" :disabled="busy"
          :aria-invalid="field === 'key'" :aria-describedby="field === 'key' ? 'key-error' : undefined">
      </label>
      <p v-if="warning && field !== 'server'" id="key-error" class="notice" role="alert"><CircleAlert />{{ warning }}</p>
      <button type="submit" class="primary" :disabled="!key || busy">{{ busy ? 'Connecting…' : 'Connect' }}</button>
    </form>

    <section v-else-if="settings && report.local" class="page">
      <h2>Local report</h2>
      <p>Everyplace reads local-summary.json on this computer. Stop the local collector, move the file and reopen the app to connect a workspace.</p>
    </section>
    <section v-else-if="settings" class="page">
      <h2>Connection</h2>
      <p>{{ report.server }}</p>
      <p>Disconnecting removes the saved key from this computer. Other devices keep their access.</p>
      <template v-if="confirming">
        <p id="disconnect-warning">Keep a copy of the key to reconnect. Everyplace only shows it once.</p>
        <button ref="cancel" class="outline" aria-describedby="disconnect-warning" @click="confirmDisconnect(false)">Cancel</button>
        <button class="outline caution" :disabled="busy" aria-describedby="disconnect-warning" @click="run(api.disconnect)">Disconnect this device</button>
      </template>
      <button v-else ref="disconnect" class="outline" :disabled="busy" @click="confirmDisconnect(true)">Disconnect</button>
    </section>

    <template v-else-if="providers.length">
      <Provider v-for="group in providers" :key="group.provider" :group="group" :now="now" :updated-at="report.updatedAt" />
    </template>
    <section v-else-if="report.status === 'error'" class="page">
      <h2>Waiting for quotas</h2>
      <button class="outline" :aria-disabled="busy" @click="retry(api.refresh, $event)">{{ busy ? 'Refreshing…' : 'Try again' }}</button>
    </section>
    <section v-else class="page">
      <h2>{{ report.updatedAt ? 'No accounts reported' : 'Waiting for quotas' }}</h2>
      <p>Choose a primary server and turn on account reporting in Teleproxy settings.</p>
    </section>
  </main>

  <footer v-if="!setup">
    <span role="status" :class="{ caution: warning || (status && !busy && !loading) }">{{ status }}</span>
    <button v-if="connected" class="link" @click="open">Open Everyplace <ArrowUpRight /></button>
  </footer>
</template>
