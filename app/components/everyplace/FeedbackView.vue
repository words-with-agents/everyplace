<script setup lang="ts">
import PageHeader from "./PageHeader.vue"
import CopyPrompt from "./CopyPrompt.vue"
defineProps<{ workspace: { id: string } }>()
const message = ref("")
const state = ref<"idle" | "sending" | "sent" | "failed">("idle")
const failure = ref("")
async function send() {
  if (!message.value.trim()) return
  state.value = "sending"
  try {
    await $fetch("/api/feedback", { method: "POST", body: { message: message.value.trim() } })
    message.value = ""
    state.value = "sent"
  } catch (error) {
    failure.value = problemText(error)
    state.value = "failed"
  }
}
</script>

<template>
  <div class="flex flex-col gap-6">
    <PageHeader title="Feedback" />

    <div v-if="state === 'sent'" class="everyplace-empty">
      <UiIcon name="i-lucide-circle-check" class="text-muted" />
      <p class="font-medium">Thanks, we got it</p>
      <UiButton class="rounded-full" variant="outline" label="Send another" @click="state = 'idle'" />
    </div>

    <form v-else class="flex flex-col gap-3" @submit.prevent="send">
      <label for="everyplace-feedback" class="text-sm font-medium">What could we improve?</label>
      <UiTextarea
        id="everyplace-feedback"
        v-model="message"
        class="min-h-40 w-full"
        :rows="7"
        autoresize
        maxlength="2000"
        placeholder="I tried to… and expected…"
      />
      <p v-if="state === 'failed'" class="text-sm text-error" role="alert">It didn't send. Your message is still here. {{ failure }}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <CopyPrompt action="feedback" :workspace="workspace" />
        <UiButton
          class="rounded-full"
          type="submit"
          label="Send feedback"
          :loading="state === 'sending'"
          :disabled="!message.trim()"
        />
      </div>
    </form>
  </div>
</template>
