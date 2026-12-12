<script setup lang="ts">
import CopyPrompt from "./CopyPrompt.vue"
defineProps<{ workspace: { id: string } }>()
const message = ref("")
const state = ref<"idle" | "sending" | "sent" | "failed">("idle")
async function send() {
  if (!message.value.trim()) return
  state.value = "sending"
  try {
    await $fetch("/api/feedback", { method: "POST", body: { message: message.value.trim() } })
    message.value = ""
    state.value = "sent"
  } catch {
    state.value = "failed"
  }
}
</script>

<template>
  <div class="flex max-w-2xl flex-col gap-8">
    <div>
      <h1 class="text-3xl font-semibold tracking-tight">Feedback</h1>
      <p class="mt-1.5 text-sm text-muted">Tell us what got in your way or what you wish Loadout did.</p>
    </div>

    <div v-if="state === 'sent'" class="loadout-empty">
      <UiIcon name="i-lucide-circle-check" class="text-muted" />
      <p class="font-medium">Thanks, we got it</p>
      <p class="text-sm text-muted">Your feedback is in the Loadout team’s inbox.</p>
      <UiButton class="rounded-full" variant="outline" label="Send another" @click="state = 'idle'" />
    </div>

    <form v-else class="flex flex-col gap-3" @submit.prevent="send">
      <label for="loadout-feedback" class="text-sm font-medium">Your message</label>
      <UiTextarea
        id="loadout-feedback"
        v-model="message"
        :rows="7"
        autoresize
        maxlength="2000"
        placeholder="I tried to… and expected…"
      />
      <p v-if="state === 'failed'" class="text-sm text-error" role="alert">It didn't send. Your message is still here. Try again.</p>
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
