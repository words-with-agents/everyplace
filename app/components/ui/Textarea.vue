<script setup lang="ts">
import { nextTick, onMounted, useTemplateRef, watch } from "vue"

const props = defineProps<{
  autoresize?: boolean
  rows?: number | string
  placeholder?: string
  disabled?: boolean
  readonly?: boolean
}>()

const model = defineModel<string>()
const textarea = useTemplateRef<HTMLTextAreaElement>("textarea")

function supportsFieldSizing() {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content")
}

function resize() {
  const el = textarea.value
  if (!el || !el.style) return
  if (!props.autoresize) {
    el.style.height = ""
    return
  }
  if (supportsFieldSizing()) return
  el.style.height = "auto"
  el.style.height = el.scrollHeight > 0 ? `${el.scrollHeight}px` : ""
}

function scheduleResize() {
  void nextTick(resize)
}

onMounted(resize)
watch([model, () => props.autoresize], scheduleResize, { flush: "post" })

const focus = () => textarea.value?.focus()
defineExpose({ focus })
</script>

<template>
  <textarea
    ref="textarea"
    v-model="model"
    data-slot="textarea"
    :data-autoresize="autoresize || undefined"
    :rows="rows"
    :placeholder="placeholder"
    :disabled="disabled"
    :readonly="readonly"
    @input="resize"
    @paste="scheduleResize"
  />
</template>

<style scoped>
textarea[data-autoresize] {
  field-sizing: content;
  resize: none;
}
</style>
