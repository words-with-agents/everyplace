<script setup lang="ts">
import { useCopy } from "vite-hub/ui"

defineOptions({ inheritAttrs: false })
const props = defineProps<{ value: string; label: string; iconOnly?: boolean }>()
const emit = defineEmits<{ copy: [] }>()
const { copy, copied } = useCopy({ duration: 1500 })
const last = ref("")
const manual = ref(false)
const success = computed(() => copied.value && last.value === props.value)

async function copyText() {
  const value = props.value
  const ok = await copy(value)
  if (value !== props.value) return
  last.value = value
  if (ok) emit("copy")
  else manual.value = true
}
</script>

<template>
  <UiButton v-bind="$attrs" :icon="success ? 'i-lucide-check' : 'i-lucide-copy'" :label="iconOnly ? undefined : success ? 'Copied' : label" :aria-label="iconOnly ? (success ? 'Copied' : label) : undefined" aria-live="polite" @click="copyText" />
  <UiModal v-if="manual" v-model:open="manual" :title="label" description="Clipboard access is blocked. Select and copy the text below." initial-focus="textarea">
    <template #body>
      <textarea class="w-full font-mono text-sm" :aria-label="label" rows="4" readonly :value="last" @focus="($event.target as HTMLTextAreaElement).select()" />
    </template>
  </UiModal>
</template>
