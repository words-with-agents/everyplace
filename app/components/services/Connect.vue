<script setup lang="ts">
import { serviceConnection, problemText, serviceTier } from "~/utils/services"

const { address, problem } = defineProps<{ address: string; problem: string | null }>()
/** A link from an assistant may name the service instead of giving its address. */
const connection = serviceConnection(address)
const url = connection?.url
const tier = url && serviceTier(url.href)
const mounted = useMounted()
const pending = ref(false)
const { send, noPasskey } = useDecision()
const failure = ref(problem === "cancelled"
  ? "You didn’t finish signing in, so nothing was connected."
  : problem ? "The service didn’t complete the sign-in, so nothing was connected. You can try again." : "")

async function connect() {
  if (!connection) return
  pending.value = true
  failure.value = ""
  try {
    const { url: page } = await send<{ url: string }>("/api/services", { address: connection.address })
    location.assign(page)
  } catch (error) {
    failure.value = problemText(error)
    pending.value = false
  }
}
</script>

<template>
  <template v-if="url && tier">
    <h1 class="text-2xl font-semibold">Connect {{ url.host }}?</h1>
    <p>You sign in on the service’s own page. Your assistant can then ask to use it, and you decide what it may do.</p>
    <dl class="space-y-3 rounded-lg bg-muted p-4">
      <div>
        <dt class="text-xs text-muted">Service</dt>
        <dd class="font-medium">{{ url.host }}</dd>
        <dd class="text-xs text-muted">{{ url.href }}</dd>
      </div>
      <div>
        <!-- A service that asks to sign in anywhere else is refused before the person leaves Everyplace. -->
        <dt class="text-xs text-muted">Where you sign in</dt>
        <dd class="font-medium">{{ url.host }}</dd>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <dt class="sr-only">What we know about it</dt>
        <dd><UiBadge :label="tier.label" variant="outline" /></dd>
        <dd>{{ tier.note }}</dd>
      </div>
    </dl>
    <p v-if="failure" role="alert">{{ failure }}</p>
    <div class="flex flex-wrap items-center justify-end gap-4">
      <a class="underline" href="/services">Cancel</a>
      <UiButton :label="pending ? `Opening ${url.host}…` : noPasskey ? 'Add a passkey and continue' : `Continue to ${url.host}`" :disabled="!mounted" :loading="pending" @click="connect" />
    </div>
  </template>
  <template v-else>
    <h1 class="text-2xl font-semibold">Connect a service</h1>
    <ServicesAddress :address="address" />
  </template>
</template>
