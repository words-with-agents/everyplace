<script setup lang="ts">
defineProps<{ provider: "google" | "github" }>()
</script>

<template>
  <img v-if="provider === 'google'" src="/google.svg" width="20" height="20" alt="" class="shrink-0">
  <UiIcon v-else name="i-simple-icons-github" />
</template>
