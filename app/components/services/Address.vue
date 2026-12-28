<script setup lang="ts">
import { serviceAddressHelp, serviceAddressLimit, serviceUrl } from "~/utils/services"

const { address = "" } = defineProps<{ address?: string }>()
const value = ref(address)
const problem = ref(address ? serviceAddressHelp : "")

function preview() {
  const url = serviceUrl(value.value)
  if (!url) {
    problem.value = value.value.trim().length > serviceAddressLimit
      ? `Enter an address of at most ${serviceAddressLimit} characters.`
      : serviceAddressHelp
    return
  }
  location.assign(`/services?${new URLSearchParams({ connect: value.value.trim() })}`)
}
</script>

<template>
  <form @submit.prevent="preview" class="space-y-2">
    <UiFormField label="Address of the service">
      <UiInput v-model="value" type="url" required placeholder="https://" spellcheck="false" autocomplete="off" :aria-invalid="!!problem" aria-describedby="service-address-help" class="w-full" />
    </UiFormField>
    <p v-if="problem" id="service-address-help" role="alert">{{ problem }}</p>
    <p v-else id="service-address-help" class="text-muted">You find it in the help of the service, where it explains how to connect an assistant.</p>
    <div class="flex justify-end"><UiButton type="submit" label="Next" /></div>
  </form>
</template>
