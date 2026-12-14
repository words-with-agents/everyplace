<script setup lang="ts">
import { useClipboard } from "@vueuse/core"
import { safeParse } from "valibot"
import { ProxyEndpoint } from "../../../shared/teleproxy"

const props = defineProps<{ workspaceId: string; machine: { id: string; name: string } }>()
const path = `/api/workspaces/${props.workspaceId}/teleproxy-endpoint` as const
const { data, status, refresh } = useFetch(path, { server: false, key: path + props.machine.id })
const { copy, copied, text } = useClipboard({ legacy: true })
const endpoint = computed(() => data.value?.endpoint)
const draft = ref({ hostname: "", address: "" })
const editing = ref(false)
const showSetup = ref(false)
const busy = ref(false)
const error = ref("")

function edit({ hostname, address }: ProxyEndpoint) {
  draft.value = { hostname, address }
  error.value = ""
  editing.value = true
}

async function save(value: ProxyEndpoint | null) {
  const parsed = value && safeParse(ProxyEndpoint, value)
  if (parsed && !parsed.success) {
    error.value = "Enter a full subdomain and the server’s IPv4 or IPv6 address."
    return
  }
  busy.value = true
  error.value = ""
  try {
    data.value = await $fetch(path, { method: "POST", body: { machineId: props.machine.id, endpoint: parsed?.output ?? null } })
    showSetup.value = !!value
    editing.value = false
    draft.value = { hostname: "", address: "" }
  } catch {
    error.value = "Couldn’t save the endpoint. Check the primary server and try again."
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="space-y-3 text-sm">
    <h2 class="font-medium">Direct endpoint</h2>
    <p v-if="status === 'pending'" class="text-muted">Loading endpoint…</p>
    <div v-else-if="data?.machineId !== machine.id" class="flex items-center gap-2">
      Check the primary server.
      <UiButton label="Reload" variant="outline" size="sm" @click="refresh()" />
    </div>
    <form v-else-if="!endpoint || editing" class="space-y-3" @submit.prevent="save(draft)">
      <p class="text-muted">You’ll need to update DNS and Caddy on {{ machine.name }}.</p>
      <div class="grid gap-3 sm:grid-cols-2">
        <label>Subdomain<UiInput v-model="draft.hostname" class="mt-1" placeholder="models.example.org" required /></label>
        <label>Server IP<UiInput v-model="draft.address" class="mt-1" placeholder="203.0.113.4" required /></label>
      </div>
      <div class="flex gap-2">
        <UiButton label="Save" type="submit" size="sm" :loading="busy" />
        <UiButton v-if="editing" label="Cancel" type="button" size="sm" variant="ghost" :disabled="busy" @click="editing = false; error = ''" />
      </div>
    </form>
    <template v-else>
      <p class="wrap-anywhere">{{ endpoint.hostname }} → {{ endpoint.address }}</p>
      <div class="flex flex-wrap gap-2">
        <UiButton size="sm" variant="outline" icon="i-lucide-copy" :label="copied && text === endpoint.gateway ? 'Copied' : 'Copy gateway URL'" @click="copy(endpoint.gateway)" />
        <UiButton label="Edit" size="sm" variant="outline" :disabled="busy" @click="edit(endpoint)" />
        <UiButton label="Remove" size="sm" variant="ghost" :loading="busy" @click="save(null)" />
      </div>
      <p class="text-xs text-muted">Changes here leave DNS and Caddy untouched.</p>
      <details :open="showSetup" class="space-y-3">
        <summary class="cursor-pointer font-medium">DNS &amp; Caddy setup</summary>
        <p>Add this record. In Cloudflare, choose <strong>DNS only</strong> to bypass Workers.</p>
        <code class="block rounded-md bg-muted p-3 text-xs wrap-anywhere">{{ endpoint.dns.type }} &nbsp; {{ endpoint.hostname }} &nbsp; {{ endpoint.address }}</code>
        <div class="flex flex-wrap gap-4">
          <a v-for="(url, label) in endpoint.providers" :key="label" :href="url" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 font-medium hover:underline">
            {{ label }} <UiIcon name="i-lucide-arrow-up-right" />
          </a>
        </div>
        <p>On {{ machine.name }}, remove <code>--environ</code> from Caddy’s startup command before adding a key. It logs secrets.</p>
        <p>Follow the <a href="https://github.com/words-with-agents/everyplace/blob/main/docs/reference.md#set-the-caddy-client-key" class="underline" target="_blank" rel="noopener noreferrer">client key setup</a> for Codex and Claude Code. Restart Caddy after key changes.</p>
        <UiButton size="sm" variant="outline" icon="i-lucide-copy" :label="copied && text === endpoint.caddyfile ? 'Copied' : 'Copy site block'" @click="copy(endpoint.caddyfile)" />
      </details>
    </template>
    <p v-if="error" role="alert" class="text-error">{{ error }}</p>
  </section>
</template>
