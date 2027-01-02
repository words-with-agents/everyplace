<script setup lang="ts">
import { problemText } from "~/utils/services"

const { error, gone = "It ended, or it belongs to another Everyplace account." } = defineProps<{ error: unknown; gone?: string }>()
const missing = computed(() => (error as { statusCode?: number }).statusCode === 404)
</script>

<template>
  <h1 class="text-2xl font-semibold">{{ missing ? "Nothing to see here" : "This page didn’t load" }}</h1>
  <p role="alert">{{ missing ? gone : problemText(error) }}</p>
</template>
