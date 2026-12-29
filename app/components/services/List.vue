<script setup lang="ts">
import { visibleText } from "~/utils/services"

interface Service { id: string; name: string; account: string | null; connected: boolean }
const { data, error } = await useFetch<{ services: Service[] }>("/api/services")
</script>

<template>
  <ServicesMissing v-if="error" :error="error" />
  <template v-else-if="data">
    <h1 class="text-2xl font-semibold">Online services</h1>
    <p>Your assistant can use the services you connect here from any computer. It asks you before it reads something new, and before every change.</p>
    <ServicesPrompt />
    <ul v-if="data.services.length" class="divide-y divide-default rounded-lg border border-default">
      <li v-for="service in data.services" :key="service.id">
        <a :href="`/services?service=${service.id}`" class="flex min-h-11 flex-wrap items-center justify-between gap-x-4 px-4 py-3">
          <span class="font-medium underline">{{ service.name }}</span>
          <span class="text-muted">{{ service.connected ? visibleText(service.account ?? "Connected") : "Sign-in ended" }}</span>
        </a>
      </li>
    </ul>
    <p v-else class="rounded-lg bg-muted p-4">You have not connected a service yet.</p>
    <h2 class="mt-4 text-base font-semibold">Connect a service</h2>
    <ServicesAddress />
    <ServicesDisconnect v-if="data.services.length > 1" class="mt-4" />
  </template>
</template>
