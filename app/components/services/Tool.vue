<script setup lang="ts">
import { nameList, problemText, visibleText } from "~/utils/services"

interface Tool { name: string; description: string; reads: boolean; hash: string; allowed: boolean; changed: boolean; inputSchema: object; alsoReads: string[]; service: { name: string; account: string | null } }
const { service, name } = defineProps<{ service: string; name: string }>()
const emit = defineEmits<{ decided: [] }>()
const page = `/api/services/${encodeURIComponent(service)}/tools/${encodeURIComponent(name)}`
const { data: tool, error } = await useFetch<Tool>(page)
const mounted = useMounted()
const pending = ref(false)
const failure = ref("")
const saved = ref("")
const { send, noPasskey } = useDecision()

async function decide(allowed: boolean) {
  pending.value = true
  failure.value = saved.value = ""
  try {
    await send(page, { hash: tool.value!.hash, allowed })
    saved.value = allowed ? "Allowed. Go back to your assistant and write ok." : tool.value!.allowed ? "Your assistant can’t use it any more." : "Saved. Go back to your assistant and write ok."
    Object.assign(tool.value!, { allowed, changed: false })
    emit("decided")
  } catch (error) {
    failure.value = problemText(error)
  }
  pending.value = false
}
</script>

<template>
  <ServicesMissing v-if="error" :error="error" />
  <template v-else-if="tool">
    <h1 class="text-2xl font-semibold">{{ tool.reads ? "Let your assistant read this?" : "This can change something" }}</h1>
    <ServicesAccount :service="tool.service">
      <div>
        <dt class="text-xs text-muted">What it runs</dt>
        <dd class="font-medium">{{ visibleText(tool.name) }}</dd>
      </div>
      <div v-if="tool.description">
        <dt class="text-xs text-muted">What the service says it does</dt>
        <dd class="whitespace-pre-wrap">{{ visibleText(tool.description) }}</dd>
      </div>
      <div>
        <dt class="text-xs text-muted">What it asks for, as the service describes it to your assistant</dt>
        <dd><pre tabindex="0" class="max-h-60 overflow-auto text-xs whitespace-pre-wrap wrap-anywhere">{{ visibleText(JSON.stringify(tool.inputSchema, null, 2)) }}</pre></dd>
      </div>
    </ServicesAccount>
    <p v-if="tool.changed" role="status">This is new, or the service changed it since you last saw it. Your assistant can’t use it until you decide.</p>
    <p v-if="tool.reads">If you allow it, your assistant can use it without asking you each time, also on every computer you paired with full access. The service says that it only reads, and we can’t check that.</p>
    <p v-else>Your assistant has to ask you every time. You see exactly what it wants to send before anything happens.</p>
    <p v-if="tool.reads && !tool.allowed && tool.alsoReads.length">Your assistants can already read from {{ nameList(tool.alsoReads) }}. What they read in one service can end up in what they ask another one.</p>
    <p v-if="saved" role="status">{{ saved }}</p>
    <p v-if="failure" role="alert">{{ failure }}</p>
    <div class="flex justify-end">
      <UiButton v-if="tool.reads && tool.allowed" label="Stop allowing it" variant="outline" :disabled="!mounted" :loading="pending" @click="decide(false)" />
      <UiButton v-else-if="tool.reads" :label="noPasskey ? 'Add a passkey and allow' : 'Allow'" :disabled="!mounted" :loading="pending" @click="decide(true)" />
      <UiButton v-else-if="tool.changed" label="OK, it can ask me" :disabled="!mounted" :loading="pending" @click="decide(false)" />
    </div>
  </template>
</template>
