<script setup lang="ts">
import { problemText } from "~/utils/services"

/** Disconnects one service, or all of them when there is none here. */
const { service } = defineProps<{ service?: { id: string; name: string } }>()
const mounted = useMounted()
const open = ref(false)
// The dialog loads on first use and then stays, so that it can close as usual.
const dialogMounted = ref(false)
const loadDialog = () => import("../ui/Modal.vue").catch(() => undefined)
async function ask() {
  if (!await loadDialog()) return
  dialogMounted.value = true
  open.value = true
}
const pending = ref(false)
const failure = ref("")
const result = ref<{ unconfirmed: string[]; failed: string[] }>()

async function disconnect() {
  pending.value = true
  failure.value = ""
  try {
    const { unconfirmed, failed } = await $fetch<{ unconfirmed: string[]; failed: string[] }>(service ? `/api/services/${service.id}` : "/api/services", { method: "DELETE" })
    if (!unconfirmed.length && !failed.length) return location.assign("/services")
    result.value = { unconfirmed, failed }
    open.value = false
  } catch (error) {
    failure.value = problemText(error)
  }
  pending.value = false
}
</script>

<template>
  <div class="space-y-2">
    <div v-if="result" role="status" class="space-y-2 rounded-lg bg-muted p-4">
      <p v-if="result.unconfirmed.length">Disconnected. Everyplace has no access left, but {{ result.unconfirmed.join(", ") }} did not confirm it. Remove Everyplace in your account there too.</p>
      <p v-if="result.failed.length">Still connected: {{ result.failed.join(", ") }}. Try again.</p>
      <a class="underline" href="/services">Your online services</a>
    </div>
    <UiButton v-else :label="service ? 'Disconnect' : 'Disconnect all'" variant="outline" color="error" :disabled="!mounted" @pointerenter="loadDialog" @focus="loadDialog" @click="ask" />
    <LazyUiModal
      v-if="dialogMounted"
      v-model:open="open"
      :title="service ? `Disconnect ${service.name}?` : 'Disconnect all your services?'"
      :description="service ? 'Your assistant can’t use it any more, and requests that wait for you end. What it already did there stays.' : 'Your assistants can’t use them any more, and requests that wait for you end. What they already did there stays. To use services again, you also connect each assistant again.'"
      :busy="pending"
    >
      <template #footer>
        <p v-if="failure" role="alert" class="mb-3 text-sm">{{ failure }}</p>
        <div class="flex justify-end gap-2">
          <UiButton label="Cancel" variant="outline" :disabled="pending" @click="open = false" />
          <UiButton label="Disconnect" color="error" :loading="pending" @click="disconnect" />
        </div>
      </template>
    </LazyUiModal>
  </div>
</template>
