<script setup lang="ts">
import { visibleText } from "~/utils/services"

interface Tool { name: string; description: string; reads: boolean; allowed?: boolean }
interface Service { id: string; name: string; url: string; account: string | null; connected: boolean; tools: Tool[]; activity: { tool: string; at: number; outcome: string }[] }
const { id } = defineProps<{ id: string }>()
const { data: service, error } = await useFetch<Service>(`/api/services/${encodeURIComponent(id)}`)
const access = ({ reads, allowed }: Tool) => !reads ? "Asks you every time" : allowed ? "Allowed" : "Not allowed yet"
const toolPage = (tool: Tool) => `/services?${new URLSearchParams({ service: id, tool: tool.name })}`
const outcomes: Record<string, string> = { started: "Not confirmed", succeeded: "Done", failed: "Didn’t work", denied: "Stopped" }
</script>

<template>
  <ServicesMissing v-if="error" :error="error" />
  <template v-else-if="service">
    <h1 class="text-2xl font-semibold">{{ service.name }}</h1>
    <p v-if="!service.connected" role="alert">Your sign-in to this service ended. Disconnect it, then connect it again.</p>
    <ServicesAccount :service="service" />
    <h2 class="mt-4 text-base font-semibold">What your assistant can ask for</h2>
    <ul v-if="service.tools.length" class="divide-y divide-default rounded-lg border border-default">
      <li v-for="tool in service.tools" :key="tool.name">
        <a :href="toolPage(tool)" class="block px-4 py-3">
          <span class="flex flex-wrap items-center justify-between gap-x-4">
            <span class="font-medium underline">{{ visibleText(tool.name) }}</span>
            <span class="text-xs text-muted">{{ access(tool) }}</span>
          </span>
          <span class="line-clamp-2 text-muted">{{ visibleText(tool.description) }}</span>
        </a>
      </li>
    </ul>
    <p v-else class="text-muted">This service offers nothing for an assistant.</p>
    <h2 class="mt-4 text-base font-semibold">Activity in the last 14 days</h2>
    <ul v-if="service.activity.length" class="space-y-1">
      <li v-for="(event, index) in service.activity" :key="index" class="flex flex-wrap justify-between gap-x-4">
        <span>{{ visibleText(event.tool) }}</span>
        <span class="text-muted">{{ outcomes[event.outcome] ?? event.outcome }} · <ClientOnly>{{ new Date(event.at).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" }) }}</ClientOnly></span>
      </li>
    </ul>
    <p v-else class="text-muted">Nothing yet. We keep what ran and when, never what was sent or answered.</p>
    <ServicesDisconnect class="mt-4" :service="service" />
  </template>
</template>
