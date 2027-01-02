<script setup lang="ts">
import type { LinkFailure } from "../../../composables/useLinkMachines"

const props = defineProps<{
  state: { draft: Ref<string>, sending: Ref<boolean> }
  caveat?: "open-elsewhere"
  send: (text: string) => Promise<LinkFailure | null>
}>()
const emit = defineEmits<{ sending: [] }>()

const { draft, sending } = props.state

async function submit() {
  const text = draft.value.trim()
  if (!text || sending.value) return
  draft.value = ""
  sending.value = true
  emit("sending")
  const failure = await props.send(text)
  sending.value = false
  if (failure && !draft.value) draft.value = text
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void submit()
}
</script>

<template>
  <form class="flex flex-col gap-2" @submit.prevent="submit">
    <p v-if="caveat === 'open-elsewhere'" class="text-xs text-muted">A terminal that has this session open will not show the message.</p>
    <div class="flex items-end gap-2">
      <UiTextarea v-model="draft" class="min-h-10 flex-1" :rows="1" autoresize aria-label="Message to the session" placeholder="Message the agent. Enter sends, Shift+Enter adds a line." @keydown="onKeydown" />
      <UiButton type="submit" icon="i-lucide-send-horizontal" label="Send" :loading="sending" :disabled="!draft.trim()" />
    </div>
  </form>
</template>
