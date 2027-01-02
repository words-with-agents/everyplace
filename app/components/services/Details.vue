<script lang="ts">
const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" })
</script>

<script setup lang="ts">
import { DESCRIPTION_LENGTH } from "#shared/service-scope"
import { nameList, problemText, visibleText } from "~/utils/services"

interface Tool { name: string; description: string; reads: boolean; hash: string; allowed?: boolean }
interface Service { id: string; name: string; url: string; account: string | null; connected: boolean; tools: Tool[]; alsoReads: string[]; activity: { tool: string; at: number; outcome: string }[] }
const { id } = defineProps<{ id: string }>()
const { data: service, error } = await useFetch<Service>(`/api/services/${encodeURIComponent(id)}`)
/** The list keeps only the start of a long description, so the person reads the rest on the page of the tool. */
const isCut = ({ description }: Tool) => description.length >= DESCRIPTION_LENGTH
const access = (tool: Tool) => !tool.reads ? "Asks you every time" : tool.allowed ? "Allowed" : isCut(tool) ? "Open it to decide" : "Not allowed yet"
const toolPage = (tool: Tool) => `/services?${new URLSearchParams({ service: id, tool: tool.name })}`
const mounted = useMounted()
const pending = ref(false)
const failure = ref("")
const saved = ref(false)
const { send, noPasskey } = useDecision()
/** What only reads and the person has not allowed yet. One decision covers all of it. */
const asks = computed(() => service.value?.connected ? service.value.tools.filter(tool => tool.reads && !tool.allowed && !isCut(tool)) : [])

async function allow() {
  pending.value = true
  saved.value = false
  failure.value = ""
  const asked = asks.value
  try {
    const { tools } = await send<{ tools: Tool[] }>(`/api/services/${encodeURIComponent(id)}/tools`, { allow: asked.map(({ name, hash }) => ({ name, hash })) })
    service.value = { ...service.value!, tools }
    if (tools.some(tool => tool.allowed && asked.some(({ name }) => name === tool.name))) saved.value = true
    else failure.value = "The service doesn’t offer any of these now. No new tools were allowed. The list has been refreshed."
  } catch (error) {
    failure.value = problemText(error)
  }
  pending.value = false
}
const outcomes: Record<string, string> = { started: "Not confirmed", succeeded: "Done", failed: "Didn’t work", denied: "Stopped" }
</script>

<template>
  <ServicesMissing v-if="error" :error="error" />
  <template v-else-if="service">
    <h1 class="text-2xl font-semibold">{{ service.name }}</h1>
    <p v-if="!service.connected" role="alert">Your sign-in to this service ended. Disconnect it, then connect it again.</p>
    <ServicesAccount :service="service" />
    <section v-if="asks.length" class="space-y-3 rounded-lg border border-default p-4">
      <h2 class="text-base font-semibold">Let your assistant look things up here?</h2>
      <p>It can then use everything marked “Not allowed yet” below without asking you each time, also on every computer you paired with full access. The service says that these only read, and we can’t check that. Before every change, it still asks you.</p>
      <p v-if="service.alsoReads.length">Your assistants can already read from {{ nameList(service.alsoReads) }}. What they read in one service can end up in what they ask another one.</p>
      <div class="flex justify-end"><UiButton :label="noPasskey ? 'Add a passkey and allow' : 'Allow'" :disabled="!mounted" :loading="pending" @click="allow" /></div>
    </section>
    <p v-if="failure" role="alert">{{ failure }}</p>
    <p v-if="saved" role="status" class="font-medium">Allowed. Go back to your assistant and write ok.</p>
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
        <span class="text-muted">{{ outcomes[event.outcome] ?? event.outcome }} · <ClientOnly>{{ TIMESTAMP_FORMAT.format(event.at) }}</ClientOnly></span>
      </li>
    </ul>
    <p v-else class="text-muted">Nothing yet. You will see what ran here, and when.</p>
    <ServicesDisconnect class="mt-4" :service="service" />
  </template>
</template>
