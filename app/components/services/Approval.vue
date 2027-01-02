<script setup lang="ts">
import { nameList, problemText, visibleText } from "~/utils/services"

interface Approval { tool: string; input: Record<string, unknown>; status: string; service: { name: string; account: string | null }; readBefore: string[] }
const { id } = defineProps<{ id: string }>()
const page = `/api/services/approvals/${encodeURIComponent(id)}`
const { data: approval, error } = await useFetch<Approval>(page)
const mounted = useMounted()
const pending = ref(false)
const failure = ref("")
const { send, noPasskey, asking } = useDecision()
const approveLabel = computed(() => asking.value ? "Waiting for your passkey…" : pending.value ? "Sending…" : noPasskey.value ? "Add a passkey and approve" : "Approve once")

const results = computed<Record<string, string>>(() => ({
  running: "You approved this. The service has not answered yet.",
  done: "Done. The service received it once.",
  denied: "You said no, so nothing was sent.",
  failed: "This did not happen. The service refused it, or changed how it works since you connected it.",
  unknown: `We sent this once, but the service did not confirm it, so it may have happened. Check in ${approval.value?.service.name} before you ask for it again.`,
}))

async function answer(approve: boolean) {
  pending.value = true
  failure.value = ""
  try {
    approval.value!.status = (await send<{ status: string }>(page, { approve })).status
  } catch (error) {
    failure.value = problemText(error)
  }
  pending.value = false
}
</script>

<template>
  <ServicesMissing v-if="error" :error="error" gone="This request ended, or it belongs to another Everyplace account. If you didn’t approve it in 15 minutes, nothing was sent. Ask your assistant again if you still want it." />
  <template v-else-if="approval">
    <h1 class="text-2xl font-semibold">{{ approval.status === "waiting" ? "Do you want to do this?" : "What became of this" }}</h1>
    <ServicesAccount :service="approval.service">
      <div>
        <dt class="text-xs text-muted">What it runs</dt>
        <dd class="font-medium">{{ visibleText(approval.tool) }}</dd>
      </div>
    </ServicesAccount>
    <h2 class="text-base font-semibold">Exactly what it sends</h2>
    <ServicesInput :input="approval.input" />
    <template v-if="approval.status === 'waiting'">
      <p v-if="approval.readBefore.length">In the day before this, your assistants also read from {{ nameList(approval.readBefore) }}. Check that nothing from there is in what it sends, unless you want that.</p>
      <p>Approve only if you just asked your assistant for exactly this. It runs once, and we can’t undo it.</p>
      <p v-if="failure" role="alert">{{ failure }}</p>
      <div class="flex justify-end gap-2">
        <UiButton label="Don’t do it" variant="outline" :disabled="!mounted || pending" @click="answer(false)" />
        <UiButton :label="approveLabel" :disabled="!mounted" :loading="pending" @click="answer(true)" />
      </div>
    </template>
    <p v-else role="status" class="font-medium">{{ results[approval.status] }}</p>
  </template>
</template>
