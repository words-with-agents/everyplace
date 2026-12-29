<script setup lang="ts">
// A change that an assistant wrote and cannot ask for itself. Opening the page only shows it: the person's click makes the request.
import { takeDraft } from "~/utils/service-draft"
import { problemText, visibleText } from "~/utils/services"

interface Service { name: string; account: string | null; tools: { name: string; description: string; reads: boolean }[] }
const { service: id, name } = defineProps<{ service: string; name: string }>()
const { data: service, error } = await useFetch<Service>(`/api/services/${encodeURIComponent(id)}`)
const tool = computed(() => service.value?.tools.find(tool => tool.name === name && !tool.reads))
/** `undefined` until the browser reads the link, and `null` when the link is not complete. */
const input = ref<Record<string, unknown> | null>()
const pending = ref(false)
const failure = ref("")
/** The tool is new or changed, so the person looks at it before they go on. */
const look = ref(false)
const approval = ref("")

function read() {
  input.value = takeDraft()
}
onMounted(read)

async function send() {
  pending.value = true
  failure.value = ""
  look.value = false
  try {
    approval.value = (await $fetch<{ approval: string }>(`/api/services/${encodeURIComponent(id)}/approvals`, { method: "POST", body: { tool: name, input: input.value } })).approval
    // Reloading shows this request again instead of making another one.
    history.replaceState(history.state, "", `/services?approval=${encodeURIComponent(approval.value)}`)
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) look.value = true
    else failure.value = problemText(error)
  }
  pending.value = false
}
</script>

<template>
  <ServicesApproval v-if="approval" :id="approval" />
  <ServicesMissing v-else-if="error" :error="error" />
  <ServicesTool v-else-if="look" :service="id" :name="name" @decided="send" />
  <template v-else-if="service">
    <h1 class="text-2xl font-semibold">A change that was written for you</h1>
    <p v-if="input === null || !tool" role="alert">This link is not complete, so nothing was sent. Ask your assistant for it again.</p>
    <template v-else>
      <ServicesAccount :service="service">
        <div>
          <dt class="text-xs text-muted">What it would run</dt>
          <dd class="font-medium">{{ visibleText(tool.name) }}</dd>
        </div>
        <div v-if="tool.description">
          <dt class="text-xs text-muted">What the service says it does</dt>
          <dd class="whitespace-pre-wrap">{{ visibleText(tool.description) }}</dd>
        </div>
      </ServicesAccount>
      <h2 class="text-base font-semibold">What it would send</h2>
      <ServicesInput v-if="input" :input="input" />
      <p>Nothing was sent yet. Continue only if you just asked your assistant for exactly this. Then you can still approve it or say no.</p>
      <p v-if="failure" role="alert">{{ failure }}</p>
      <div class="flex justify-end"><UiButton label="Continue" :disabled="!input" :loading="pending" @click="send" /></div>
    </template>
  </template>
</template>
