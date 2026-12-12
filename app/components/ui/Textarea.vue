<script setup lang="ts">
import { Textarea as TextareaPart } from "@ui-sdk/vue/textarea"

const model = defineModel<string>()
defineProps<{ autoresize?: boolean }>()
</script>

<template>
  <TextareaPart v-model="model" data-slot="textarea" :auto-resize="autoresize" />
</template>
