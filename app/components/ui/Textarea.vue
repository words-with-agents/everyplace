<script setup lang="ts">
const model = defineModel<string>()
const props = defineProps<{ autoresize?: boolean }>()
const field = useTemplateRef("field")

function fit() {
  const el = field.value
  if (!el || !props.autoresize) return
  el.style.height = "auto"
  el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`
}
watch(model, fit, { flush: "post" })
let observer: ResizeObserver | undefined
onMounted(() => {
  if (!props.autoresize || !field.value) return
  fit()
  // Text wraps differently at each width, and a hidden textarea has no height until it shows.
  let width: number | undefined
  observer = new ResizeObserver(([entry]) => {
    if (entry!.contentRect.width === width) return
    width = entry!.contentRect.width
    fit()
  })
  observer.observe(field.value)
})
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <textarea ref="field" data-slot="textarea" :value="model" @input="model = ($event.target as HTMLTextAreaElement).value" />
</template>
