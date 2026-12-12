<script setup lang="ts">
import { Input as InputPart } from "@ui-sdk/vue/input"

defineOptions({ inheritAttrs: false })
const props = defineProps<{ size?: "sm"; icon?: string; autofocus?: boolean; class?: string }>()
const model = defineModel<string>()
const input = useTemplateRef("input")
onMounted(() => {
  if (props.autofocus) input.value?.$el.focus()
})
</script>

<template>
  <span class="relative inline-flex min-w-0 items-center text-sm" :class="props.class">
    <UiIcon v-if="icon" :name="icon" class="pointer-events-none absolute start-3 text-dimmed" />
    <InputPart
      ref="input"
      v-model="model"
      v-bind="$attrs"
      :autofocus="autofocus"
      data-slot="input"
      :class="{ 'ps-9': icon, 'h-7': size === 'sm' }"
    />
  </span>
</template>
