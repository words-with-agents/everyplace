<script setup lang="ts">
import { is } from "valibot"
import { ClaudeFallback, hasQuota, quotaStale, type ProxyAccount } from "../../../shared/teleproxy"

const props = defineProps<{ workspaceId: string; machineId: string; accounts: ProxyAccount[]; now: number }>()
const path = `/api/workspaces/${props.workspaceId}/claude-fallback` as const
const { data, status, refresh } = useFetch(path, { server: false, key: path + props.machineId })
const clients = { all: "All automatic launches", sdk: "T3 Code and other SDK clients", cli: "Command line only" }
const draft = ref<ClaudeFallback>()
const busy = ref(false)
const conflict = ref(false)
const error = ref("")
const confirming = ref(false)
const trigger = useTemplateRef("trigger")
const scope = useTemplateRef("scope")
const cancel = useTemplateRef("cancel")
const coarse = useMediaQuery("(pointer: coarse)")
const toast = useToast()

const preview = computed(() => {
  const rule = draft.value ?? data.value?.rule
  if (!is(ClaudeFallback, rule)) return
  const accounts = props.accounts.filter(a => a.provider === "claude")
  if (!accounts.length) return "No Claude accounts reported."
  let above = 0
  let unknown = 0
  for (const account of accounts) {
    const limit = account.models.find(m => /^(claude-)?fable\b/i.test(m.name))
    if (!limit || quotaStale(account, props.now) || (limit.renews !== null && limit.renews <= props.now)) unknown++
    else if (hasQuota(account, props.now) && limit.left > rule.remainingPercent) above++
  }
  return `${above} of ${accounts.length} Claude accounts above ${rule.remainingPercent}%.` + (unknown ? ` Missing or stale readings for ${unknown}.` : "")
})

watch(confirming, active => {
  if (active) cancel.value?.$el.focus()
}, { flush: "post" })

async function edit(open: boolean) {
  error.value = ""
  confirming.value = false
  draft.value = open ? { appliesTo: "all", remainingPercent: 0, ...data.value?.rule } : undefined
  await nextTick()
  if (!open) trigger.value?.$el.focus()
  else if (!coarse.value) scope.value?.focus()
}

async function reload() {
  conflict.value = false
  await refresh()
  await edit(false)
}

async function save() {
  if (busy.value || !data.value || !draft.value) return
  const rule = confirming.value ? null : draft.value
  busy.value = true
  error.value = ""
  try {
    data.value = await $fetch(path, { method: "POST", body: { machineId: props.machineId, revision: data.value.revision, rule } })
    toast.add({ title: rule ? "Fallback rule saved" : "Fallback rule removed", description: "The primary picks up changes on its next report." })
    await edit(false)
  } catch (e) {
    conflict.value = (e as { statusCode?: number }).statusCode === 409
    error.value = conflict.value ? "The rule or primary server changed. Reload to review the latest rule." : "Couldn't save the rule. Check your connection and try again."
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="space-y-3 text-sm" aria-labelledby="fallback-title">
    <div class="flex items-center justify-between gap-2">
      <h2 id="fallback-title" class="font-medium">Fable fallback</h2>
      <UiButton v-if="!draft && status === 'success' && data?.machineId === machineId" ref="trigger" :label="data.rule ? 'Edit rule' : 'Add rule'" size="sm" variant="outline" @click="edit(true)" />
    </div>
    <p v-if="status === 'pending'" role="status" class="text-muted">Loading rule…</p>
    <div v-else-if="status === 'error' || data?.machineId !== machineId || conflict" class="flex items-center gap-2">
      <p role="alert">{{ error || "Couldn’t load the rule. Check the primary server." }}</p>
      <UiButton label="Reload rule" size="sm" variant="outline" @click="reload()" />
    </div>
    <template v-else>
      <p v-if="!draft" class="text-muted">
        <template v-if="data.rule">{{ clients[data.rule.appliesTo] }} · Use Sonnet 5.5 at {{ data.rule.remainingPercent }}% Fable quota left.</template>
        <template v-else>Off. Switch to Sonnet 5.5 when Fable runs low.</template>
      </p>
      <form v-else id="fallback-rule" autocomplete="off" @submit.prevent="save()">
        <fieldset :disabled="busy || confirming" class="grid min-w-0 gap-3 sm:grid-cols-[1fr_auto]">
          <label class="grid min-w-0 gap-1">
            Applies to
            <select ref="scope" v-model="draft.appliesTo" data-slot="select-trigger" class="w-full pointer-coarse:min-h-11">
              <option v-for="(label, value) in clients" :key="value" :value="value">{{ label }}</option>
            </select>
          </label>
          <label class="grid gap-1">
            Fable quota left (%)
            <input v-model.number="draft.remainingPercent" data-slot="input" type="number" inputmode="numeric" min="0" max="99" step="1" required class="w-full pointer-coarse:min-h-11 sm:w-32" aria-describedby="fallback-help" />
          </label>
        </fieldset>
        <p id="fallback-help" class="mt-2 text-muted">Use 0% to exhaust Fable first. Once all eligible accounts reach this level, use Sonnet 5.5 if available.</p>
      </form>
      <p v-if="preview" role="status">{{ preview }}</p>
      <p v-if="draft || data.rule" class="text-xs text-muted">Changes reach the updated native launcher on the next five-minute report from <code>teleproxy share --watch</code>.</p>
      <p v-if="error" role="alert" class="text-error">{{ error }}</p>
      <div v-if="draft" class="flex flex-wrap gap-2">
        <UiButton v-if="confirming" color="error" label="Confirm removal" size="sm" :loading="busy" @click="save()" />
        <UiButton v-else label="Save rule" form="fallback-rule" type="submit" size="sm" :loading="busy" />
        <UiButton ref="cancel" label="Cancel" size="sm" variant="ghost" :disabled="busy" @click="confirming ? confirming = false : edit(false)" />
        <UiButton v-if="data.rule && !confirming" label="Remove rule" size="sm" variant="ghost" class="ml-auto text-error" :disabled="busy" @click="confirming = true" />
      </div>
    </template>
  </section>
</template>
