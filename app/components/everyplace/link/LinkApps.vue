<script setup lang="ts">
// The apps one paired computer reads, with its switches for each. Every change goes to that computer over the link;
// the Everyplace server never sees these settings, and nothing a session does or says is shown here.
import { formatTimeAgo } from "@vueuse/core"
import { listening } from "../../../utils/connected-apps"
import { DROP_CONNECT_PATH, parseDropOrigin } from "../../../utils/drop-connect"
import { failureWords } from "../../../utils/link-status"
import type { MachineView } from "../../../composables/useLinkMachines"

const props = defineProps<{ machine: MachineView }>()
const { apps, failure, errors, allowed, online, refresh, set, disconnect } = useConnectedApps(() => props.machine)
const { selectedId } = useLinkMachines()
const now = useClock(15_000)
const ago = (at: number) => formatTimeAgo(new Date(at), { max: "week" }, now.value)
const id = useId()
const reasonId = `${id}-reason`
const reason = computed(() => {
  const { label, status } = props.machine
  if (status.state === "blocked") return `This browser is no longer paired with ${label}. Forget this computer and pair again to manage its apps.`
  if (!online.value) return apps.value ? `${label} is offline. You can manage its apps once it's back online.` : `${label} is offline. Connected apps appear once it's back online.`
  return null
})
const confirming = ref<string | null>(null)
const address = ref("")
const addressError = ref("")

/** Opens the existing connect flow for `origin`, on this computer. */
function connectTo(origin: string) {
  selectedId.value = props.machine.id
  void navigateTo({ path: DROP_CONNECT_PATH, query: { origin } })
}

function add() {
  const origin = parseDropOrigin(address.value.trim())
  addressError.value = origin ? "" : "Enter a full app address, such as https://drop.vitehub.dev, with nothing after the site name."
  if (origin) connectTo(origin)
}

async function confirmDisconnect(origin: string) {
  confirming.value = null
  await disconnect(origin)
}
</script>

<template>
  <section :aria-labelledby="`${id}-title`" class="flex flex-col gap-2">
    <h3 :id="`${id}-title`" class="text-xs text-muted">Connected apps</h3>

    <p v-if="!allowed" class="text-xs text-muted">
      {{ machine.label }} was paired without permission to manage apps. Run <code class="font-mono">everyplace link pair --drop</code> on that computer and open the link it prints.
    </p>

    <template v-else>
      <p v-if="reason" :id="reasonId" class="text-xs" :class="machine.status.state === 'blocked' ? 'text-error' : 'text-muted'">{{ reason }}</p>
      <p v-else-if="failure?.code === 'unknown_method'" role="alert" class="text-xs text-muted">{{ machine.label }} is running an older version of Everyplace. Update Everyplace to manage its apps here.</p>
      <div v-else-if="failure" class="flex items-center gap-2 text-xs">
        <p role="alert" class="text-error">Couldn't load connected apps. {{ failureWords(failure.code, failure.message) }}</p>
        <UiButton size="sm" variant="ghost" label="Retry" @click="refresh" />
      </div>
      <p v-else-if="!apps" class="text-xs text-muted" aria-busy="true">Loading connected apps on {{ machine.label }}.</p>
      <p v-else-if="!apps.length" class="text-xs text-muted">No apps connected yet.</p>

      <ul v-if="apps?.length" class="flex flex-col gap-2">
        <li v-for="app in apps" :key="app.origin" class="flex flex-col gap-2 rounded-lg border border-default p-3 text-xs">
          <div class="flex items-start justify-between gap-2">
            <p class="min-w-0 font-mono wrap-anywhere text-highlighted">{{ app.origin }}</p>
            <UiButton
              size="sm" variant="ghost" label="Disconnect" class="-my-1.5"
              :aria-label="`Disconnect ${app.origin} from ${machine.label}`"
              :disabled="Boolean(reason)" :aria-describedby="reason ? reasonId : undefined"
              @click="confirming = app.origin"
            />
          </div>
          <p class="text-muted">When listening, receives messages from this app and wakes the matching session.</p>
          <p :class="{ muted: 'text-muted', error: 'text-error', default: 'text-default' }[listening(app, ago).tone]">
            {{ listening(app, ago).words }}
            <button v-if="listening(app, ago).reconnect && !reason" type="button" class="underline underline-offset-4 hover:text-highlighted" @click="connectTo(app.origin)">Reconnect</button>
          </p>

          <label class="flex items-center gap-2">
            <UiCheckbox
              role="switch" :model-value="app.enabled"
              :aria-label="`Listening to ${app.origin} on ${machine.label}`"
              :disabled="Boolean(reason)" :aria-describedby="reason ? reasonId : undefined"
              @update:model-value="set(app.origin, 'enabled', $event === true)"
            />
            Listening
          </label>
          <label class="flex items-start gap-2">
            <UiCheckbox
              role="switch" class="mt-0.5" :model-value="app.starts"
              :aria-label="`${app.origin} may start new sessions on ${machine.label}`"
              :disabled="Boolean(reason)" :aria-describedby="reason ? reasonId : undefined"
              @update:model-value="set(app.origin, 'starts', $event === true)"
            />
            <span>May start new sessions<span class="block text-muted">Without asking, up to 6 an hour.</span></span>
          </label>

          <p v-if="errors[app.origin]" role="alert" class="text-error">{{ errors[app.origin] }}</p>

          <div v-if="confirming === app.origin" role="group" :aria-label="`Disconnect ${app.origin}?`" class="flex flex-col gap-2 border-t border-default pt-2">
            <p>{{ machine.label }} will stop listening to this app and forget its sign-in. You can connect it again later.</p>
            <div class="flex gap-2">
              <UiButton size="sm" color="error" label="Disconnect" @click="confirmDisconnect(app.origin)" />
              <UiButton size="sm" variant="ghost" label="Keep it" @click="confirming = null" />
            </div>
          </div>
        </li>
      </ul>

      <form v-if="!reason" class="flex flex-col gap-1" novalidate @submit.prevent="add">
        <label :for="`${id}-address`" class="text-xs text-muted">Connect an app</label>
        <div class="flex gap-2">
          <UiInput :id="`${id}-address`" v-model="address" type="url" size="sm" class="min-w-0 flex-1" placeholder="https://drop.vitehub.dev" autocomplete="off" spellcheck="false" />
          <UiButton type="submit" size="sm" label="Connect" :disabled="!address.trim()" />
        </div>
        <p v-if="addressError" role="alert" class="text-xs text-error">{{ addressError }}</p>
      </form>
    </template>
  </section>
</template>
