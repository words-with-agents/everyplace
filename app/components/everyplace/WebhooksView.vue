<script setup lang="ts">
import { formatTimeAgo } from "@vueuse/core"
import type { WorkspaceDetail } from "../Workspace.vue"
import PageHeader from "./PageHeader.vue"

type Hook = {
  id: string; name: string; enabled: boolean; provider: string; model: string; project: string
  machineId: string | null; anyComputer: boolean; maxPerHour: number
  signature: { header: string } | null
}
type Delivery = { id: string; webhookId: string; at: number; outcome: string; state: string | null; detail: string | null }

const props = defineProps<{ workspace: WorkspaceDetail }>()
const base = computed(() => `/api/workspaces/${props.workspace.id}/webhooks`)
const { data, error, refresh } = await useFetch<{ webhooks: Hook[]; deliveries: Delivery[] }>(base, { deep: false })
const toast = useToast()
const hooks = computed(() => data.value?.webhooks ?? [])
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))
const recent = (id: string) => (data.value?.deliveries ?? []).filter(d => d.webhookId === id).slice(0, 5)
const now = useClock(30_000)
const ago = (at: number) => formatTimeAgo(new Date(at), { max: "week" }, now.value)

const outcomeLabel: Record<string, string> = {
  accepted: "Accepted", duplicate: "Duplicate", filtered: "Filtered out", rejected_signature: "Bad signature",
  rate_limited: "Rate limited", disabled: "Disabled", expired: "Expired",
}
function status(d: Delivery) {
  if (d.outcome !== "accepted") return outcomeLabel[d.outcome] ?? d.outcome
  return ({ queued: "Waiting for a computer", claimed: "Picked up", started: "Running", finished: "Finished", failed: "Failed" } as Record<string, string>)[d.state ?? ""] ?? "Accepted"
}
const tone = (d: Delivery) => d.state === "failed" || ["rejected_signature", "expired"].includes(d.outcome) ? "text-error" : "text-muted"

const creating = ref(false)
const busy = ref("")
const failure = ref("")
const form = reactive({ name: "", prompt: "", provider: "", model: "", project: "", machineId: "", signed: false })
const created = ref<{ name: string; url: string; signingSecret?: string }>()

async function request<T>(url: string, options: Record<string, unknown>, key: string) {
  busy.value = key
  failure.value = ""
  try {
    return await $fetch<T>(url, options)
  } catch (e) {
    failure.value = (e as { data?: { message?: string } }).data?.message ?? "That didn’t work. Try again."
  } finally {
    busy.value = ""
  }
}

async function create() {
  const body = {
    name: form.name, prompt: form.prompt, provider: form.provider.trim(), model: form.model.trim(), project: form.project.trim(),
    ...(form.machineId && { machineId: form.machineId }),
    ...(form.signed && { signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" } }),
  }
  const result = await request<{ url: string; signingSecret?: string }>(base.value, { method: "POST", body }, "create")
  if (!result) return
  created.value = { name: form.name, ...result }
  creating.value = false
  Object.assign(form, { name: "", prompt: "", model: "", project: "", signed: false })
  await refresh()
}

async function toggle(hook: Hook) {
  if (await request(`${base.value}/${hook.id}`, { method: "PATCH", body: { enabled: !hook.enabled } }, hook.id)) await refresh()
}
async function rotate(hook: Hook) {
  const result = await request<{ url: string }>(`${base.value}/${hook.id}/token`, { method: "POST" }, hook.id)
  if (result) created.value = { name: hook.name, url: result.url }
}
const removing = ref<Hook>()
async function remove() {
  const hook = removing.value!
  if (await request(`${base.value}/${hook.id}`, { method: "DELETE" }, hook.id)) {
    removing.value = undefined
    toast.add({ title: `Deleted ${hook.name}` })
    await refresh()
  }
}
const runsOn = (hook: Hook) => hook.machineId ? names.value.get(hook.machineId) ?? "Unpaired computer" : "Any computer with quota"
</script>

<template>
  <div class="flex flex-col gap-6 text-sm">
    <PageHeader title="Webhooks" :intro="hooks.length || creating ? undefined : { icon: 'i-lucide-webhook', text: 'An HTTP request starts an agent session on one of your computers.' }">
      <UiButton v-if="workspace.machines.length" icon="i-lucide-plus" label="New webhook" @click="creating = true; created = undefined" />
    </PageHeader>

    <p v-if="error" class="text-error" role="alert">Couldn’t load webhooks. Reload to try again.</p>
    <p v-if="failure" class="text-error" role="alert">{{ failure }}</p>

    <section v-if="created" class="flex flex-col gap-3 rounded-lg border border-default p-4" aria-labelledby="webhook-url">
      <h2 id="webhook-url" class="font-medium">URL for {{ created.name }}</h2>
      <p class="text-muted">Copy it now. It contains the token, and Everyplace won’t show it again.</p>
      <code class="font-mono text-xs wrap-anywhere">{{ created.url }}</code>
      <div class="flex flex-wrap gap-2">
        <UiCopyButton :value="created.url" label="Copy URL" variant="outline" />
        <UiCopyButton v-if="created.signingSecret" :value="created.signingSecret" label="Copy signing secret" variant="outline" />
        <UiButton variant="ghost" label="Done" @click="created = undefined" />
      </div>
    </section>

    <form v-if="creating" class="flex flex-col gap-4" @submit.prevent="create">
      <UiFormField label="Name"><UiInput v-model="form.name" required maxlength="80" placeholder="Review new pull requests" autocomplete="off" /></UiFormField>
      <UiFormField label="Prompt">
        <UiTextarea v-model="form.prompt" class="min-h-28 w-full" :rows="4" autoresize required />
        <span class="text-xs font-normal text-muted">The request body is added after the prompt as untrusted data.</span>
      </UiFormField>
      <div class="grid gap-4 sm:grid-cols-2">
        <UiFormField label="Provider"><UiInput v-model="form.provider" required placeholder="claudeAgent" autocomplete="off" spellcheck="false" /></UiFormField>
        <UiFormField label="Model"><UiInput v-model="form.model" required placeholder="claude-opus-5-5" autocomplete="off" spellcheck="false" /></UiFormField>
      </div>
      <UiFormField label="Project">
        <UiInput v-model="form.project" required placeholder="Project name or folder" autocomplete="off" spellcheck="false" />
      </UiFormField>
      <UiFormField label="Computer">
        <select v-model="form.machineId" class="cursor-pointer bg-default pointer-coarse:min-h-11">
          <option value="">Any computer with quota</option>
          <option v-for="m in workspace.machines" :key="m.id" :value="m.id">{{ m.name }}</option>
        </select>
      </UiFormField>
      <label class="flex items-center gap-2"><UiCheckbox v-model="form.signed" /> Verify a GitHub signature</label>
      <div class="flex flex-wrap justify-end gap-2">
        <UiButton variant="ghost" label="Cancel" @click="creating = false" />
        <UiButton type="submit" label="Create webhook" :loading="busy === 'create'" />
      </div>
    </form>

    <div v-if="!hooks.length && !creating && !error" class="everyplace-empty">
      <UiIcon name="i-lucide-webhook" class="text-muted" />
      <p class="font-medium">No webhooks yet</p>
      <p class="max-w-[60ch] text-muted">Point GitHub, a script or any service at a webhook URL. Everyplace queues each request until a computer with the Everyplace CLI picks it up.</p>
      <p v-if="!workspace.machines.length" class="text-muted">Pair a computer first.</p>
    </div>

    <ul v-if="hooks.length" class="flex flex-col">
      <li v-for="hook in hooks" :key="hook.id" class="flex flex-col gap-3 border-t border-default py-4 last:border-b">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="min-w-0">
            <h2 class="font-medium wrap-anywhere">{{ hook.name }}</h2>
            <p class="mt-1 text-xs text-muted wrap-anywhere">{{ hook.provider }} · {{ hook.model }} · {{ hook.project }} · {{ runsOn(hook) }}</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <UiBadge v-if="!hook.enabled" label="Disabled" color="warning" />
            <UiBadge v-if="hook.signature" label="Signed" />
            <UiButton variant="outline" size="sm" :label="hook.enabled ? 'Disable' : 'Enable'" :loading="busy === hook.id" @click="toggle(hook)" />
            <UiButton variant="outline" size="sm" label="New URL" :loading="busy === hook.id" @click="rotate(hook)" />
            <UiButton variant="ghost" size="sm" icon="i-lucide-trash-2" :aria-label="`Delete ${hook.name}`" @click="removing = hook" />
          </div>
        </div>
        <ul v-if="recent(hook.id).length" class="flex flex-col gap-1 text-xs tabular-nums" :aria-label="`Recent requests for ${hook.name}`">
          <li v-for="d in recent(hook.id)" :key="d.id" class="flex flex-wrap gap-x-3">
            <span class="w-40" :class="tone(d)">{{ status(d) }}</span>
            <span class="text-muted">{{ ago(d.at) }}</span>
            <span v-if="d.detail" class="min-w-0 text-muted wrap-anywhere">{{ d.detail }}</span>
          </li>
        </ul>
        <p v-else class="text-xs text-muted">No requests yet.</p>
      </li>
    </ul>

    <UiModal v-if="removing" :open="true" title="Delete this webhook?" :description="`${removing.name} and its request history will be removed. Anything still calling its URL will get a 404.`" @update:open="removing = undefined">
      <template #footer>
        <div class="flex justify-end gap-2">
          <UiButton variant="ghost" label="Keep it" @click="removing = undefined" />
          <UiButton color="error" label="Delete webhook" :loading="busy === removing.id" @click="remove" />
        </div>
      </template>
    </UiModal>
  </div>
</template>
