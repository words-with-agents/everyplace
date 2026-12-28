<script setup lang="ts">
const { address = "", problem = "" } = defineProps<{ address?: string; problem?: string }>()
const value = ref(address)
</script>

<template>
  <form action="/services" class="space-y-2">
    <UiFormField label="Address of the service">
      <UiInput v-model="value" name="connect" type="url" required placeholder="https://" spellcheck="false" autocomplete="off" :aria-invalid="!!problem" aria-describedby="service-address-help" class="w-full" />
    </UiFormField>
    <p v-if="problem" id="service-address-help" role="alert">{{ problem }}</p>
    <p v-else id="service-address-help" class="text-muted">You find it in the help of the service, where it explains how to connect an assistant.</p>
    <div class="flex justify-end"><UiButton type="submit" label="Next" /></div>
  </form>
</template>
