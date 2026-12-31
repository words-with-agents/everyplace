<script setup lang="ts">
import { is } from "valibot"
import { ClaudeFallbackRule, hasQuota, quotaStale, type ClaudeFallback, type ProxyAccount } from "../../../shared/teleproxy"
import { claudeModels, fallbackModels, fallbackRules, maxFallbackRules, modelFamily, type ClaudeModel } from "../../../packages/teleproxy/src/claude-fallback"

const props = defineProps<{ workspaceId: string; machineId: string; accounts: ProxyAccount[]; now: number }>()
const path = `/api/workspaces/${props.workspaceId}/claude-fallback` as const
const { data, status, error: unread, refresh } = useFetch(path, { server: false, key: path + props.machineId })
const clients = { all: "All automatic launches", sdk: "T3 Code and other SDK clients", cli: "Command line only" }
const saved = computed(() => fallbackRules(data.value?.rule))
const draft = ref<{ key: number; rule: ClaudeFallbackRule }[]>()
const saving = ref<"rule" | "permission">()
const busy = computed(() => !!saving.value)
const conflict = ref(false)
const error = ref("")
const trigger = useTemplateRef("trigger")
const retry = useTemplateRef("retry")
const form = useTemplateRef("form")
const coarse = useMediaQuery("(pointer: coarse)")
const toast = useToast()
let nextKey = 0

const familyName = (model: ClaudeModel) => model[0]!.toUpperCase() + model.slice(1)

function label(model: ClaudeModel) {
  const version = claudeModels[model].split("-").slice(2).join(".")
  return familyName(model) + " " + version
}

function preview(rule: ClaudeFallbackRule) {
  if (!is(ClaudeFallbackRule, rule)) return
  const accounts = props.accounts.filter(a => a.provider === "claude")
  if (!accounts.length) return "No Claude accounts reported."
  let above = 0
  let unknown = 0
  for (const account of accounts) {
    const limits = account.models.filter(m => modelFamily(m.name) === rule.from && (m.renews === null || m.renews > props.now))
    if (!limits.length || quotaStale(account, props.now)) unknown++
    else if (hasQuota(account, props.now) && limits.every(m => m.left > rule.remainingPercent)) above++
  }
  const model = familyName(rule.from)
  if (unknown === accounts.length) return `No current ${model} readings.`
  return `${above} of ${accounts.length} accounts above ${rule.remainingPercent}% for ${model}.` + (unknown ? ` Missing or stale readings for ${unknown}.` : "")
}

function row(rule: ClaudeFallbackRule = { from: "fable", to: "sonnet", appliesTo: "all", remainingPercent: 0 }) {
  return { key: nextKey++, rule: { ...rule } }
}

async function focusRule(index: number) {
  await nextTick()
  const field = form.value?.querySelectorAll("fieldset")[index]
  if (!field) form.value?.querySelector("button")?.focus()
  else if (coarse.value) field.scrollIntoView({ block: "nearest" })
  else field.querySelector("select")?.focus()
}

async function edit(open: boolean) {
  error.value = ""
  draft.value = open ? saved.value.length ? saved.value.map(row) : [row()] : undefined
  if (open) return focusRule(0)
  await nextTick()
  trigger.value?.$el.focus()
}

function changeSource(rule: ClaudeFallbackRule, event: Event) {
  const from = (event.target as HTMLSelectElement).value as ClaudeModel
  if (from === rule.to) rule.to = rule.from
  rule.from = from
}

function changeOrder(index: number, step: -1 | 0 | 1) {
  const rows = draft.value!
  const [moved] = rows.splice(index, 1)
  if (step) rows.splice(index + step, 0, moved!)
  return focusRule(Math.min(index + step, rows.length - 1))
}

async function reload() {
  conflict.value = false
  await refresh()
  await edit(false)
}

async function save(rule: ClaudeFallback | null, allowDeviceEdits?: boolean) {
  if (busy.value || !data.value) return
  const opener = document.activeElement
  saving.value = allowDeviceEdits === undefined ? "rule" : "permission"
  error.value = ""
  try {
    data.value = await $fetch(path, { method: "POST", body: { machineId: props.machineId, revision: data.value.revision, rule, allowDeviceEdits } })
    if (allowDeviceEdits !== undefined) {
      toast.add({ title: allowDeviceEdits ? "Primary server edits allowed" : "Primary server edits blocked" })
      return
    }
    toast.add({ title: rule ? "Fallback rules saved" : "Fallback disabled", description: "The primary picks up changes on its next report." })
    await edit(false)
  } catch (e) {
    conflict.value = (e as { statusCode?: number }).statusCode === 409
    error.value = conflict.value ? "The rules or primary server changed. Reload to review the latest rules." : `Couldn't save the change. ${problemText(e)}`
  } finally {
    saving.value = undefined
    if (error.value) {
      await nextTick()
      if (conflict.value) retry.value?.$el.focus()
      else if (opener instanceof HTMLElement) opener.focus()
    }
  }
}
</script>

<template>
  <section class="space-y-3 text-sm" aria-labelledby="fallback-title">
    <div class="flex items-center justify-between gap-2">
      <h2 id="fallback-title" class="font-medium">Claude fallback rules</h2>
      <UiButton v-if="!draft && !conflict && status === 'success' && data?.machineId === machineId" ref="trigger" :label="saved.length ? 'Edit rules' : 'Add rule'" size="sm" variant="outline" @click="edit(true)" />
    </div>
    <p v-if="status === 'pending'" role="status" class="text-muted">Loading rules…</p>
    <div v-else-if="status === 'error' || data?.machineId !== machineId || conflict" class="flex items-center gap-2">
      <p role="alert">{{ error || (unread ? `Couldn’t load the rules. ${problemText(unread)}` : "Couldn’t load the rules. Check the primary server.") }}</p>
      <UiButton ref="retry" label="Reload rules" size="sm" variant="outline" @click="reload()" />
    </div>
    <template v-else>
      <p v-if="draft || saved.length" id="fallback-help" class="text-muted">
        When all eligible accounts reach the limit, the first matching rule with an available fallback wins. Use 0% to exhaust the model first.
      </p>
      <form v-if="draft" id="fallback-rule" ref="form" autocomplete="off" class="space-y-3" @submit.prevent="save(draft.length ? draft.map(item => item.rule) : null)">
        <fieldset v-for="({ key, rule }, index) in draft" :key="key" :disabled="busy" class="min-w-0 space-y-2 border-t border-default pt-2" :aria-label="`Rule ${index + 1}`">
          <div class="flex items-center gap-1">
            <span class="mr-auto font-medium tabular-nums">Rule {{ index + 1 }}</span>
            <template v-if="draft.length > 1">
              <UiButton type="button" label="Up" :aria-label="`Move rule ${index + 1} up`" size="xs" variant="ghost" :disabled="index === 0" @click="changeOrder(index, -1)" />
              <UiButton type="button" label="Down" :aria-label="`Move rule ${index + 1} down`" size="xs" variant="ghost" :disabled="index === draft.length - 1" @click="changeOrder(index, 1)" />
            </template>
            <UiButton type="button" label="Remove" :aria-label="`Remove rule ${index + 1}`" size="xs" variant="ghost" class="text-error" @click="changeOrder(index, 0)" />
          </div>
          <div class="grid grid-cols-2 gap-3">
            <UiFormField label="From">
              <select :value="rule.from" data-slot="select-trigger" class="pointer-coarse:min-h-11" @change="changeSource(rule, $event)">
                <option v-for="model in fallbackModels" :key="model" :value="model">{{ familyName(model) }}</option>
              </select>
            </UiFormField>
            <UiFormField label="Fall back to">
              <select v-model="rule.to" data-slot="select-trigger" class="pointer-coarse:min-h-11">
                <option v-for="model in fallbackModels" :key="model" :value="model" :disabled="model === rule.from">{{ label(model) }}</option>
              </select>
            </UiFormField>
          </div>
          <div class="grid gap-3 sm:grid-cols-[1fr_8rem]">
            <UiFormField label="Applies to">
              <select v-model="rule.appliesTo" data-slot="select-trigger" class="pointer-coarse:min-h-11">
                <option v-for="(name, client) in clients" :key="client" :value="client">{{ name }}</option>
              </select>
            </UiFormField>
            <UiFormField label="Quota left (%)">
              <input v-model.number="rule.remainingPercent" data-slot="input" type="number" inputmode="numeric" min="0" max="99" step="1" required aria-describedby="fallback-help" />
            </UiFormField>
          </div>
          <p role="status" class="text-xs text-muted">{{ preview(rule) }}</p>
        </fieldset>
        <p v-if="!draft.length" role="status" class="text-muted">{{ saved.length ? "Disable fallback to remove all saved rules." : "Add a rule to enable fallback." }}</p>
        <UiButton type="button" label="Add rule" size="sm" variant="outline" :disabled="busy || draft.length >= maxFallbackRules" @click="focusRule(draft.push(row()) - 1)" />
      </form>
      <ol v-else-if="saved.length" class="list-decimal space-y-3 pl-5 marker:text-muted">
        <li v-for="(rule, index) in saved" :key="index">
          <div>{{ familyName(rule.from) }} → {{ label(rule.to) }} at {{ rule.remainingPercent }}% left</div>
          <div class="text-muted">{{ clients[rule.appliesTo] }}</div>
          <div class="text-xs text-muted">{{ preview(rule) }}</div>
        </li>
      </ol>
      <p v-else class="text-muted">Off. Choose another model to use when quota runs low.</p>
      <p v-if="draft || saved.length" class="text-xs text-muted">Changes reach the updated launcher on the next five-minute report from <code>teleproxy share --watch</code>.</p>
      <p v-if="error" role="alert" class="text-error">{{ error }}</p>
      <div v-if="draft" class="flex flex-wrap gap-2">
        <UiButton v-if="draft.length" variant="solid" label="Save rules" form="fallback-rule" type="submit" size="sm" :disabled="busy" :loading="saving === 'rule'" />
        <UiButton v-else-if="saved.length" color="error" label="Disable fallback" form="fallback-rule" type="submit" size="sm" :disabled="busy" :loading="saving === 'rule'" />
        <UiButton label="Cancel" size="sm" variant="ghost" :disabled="busy" @click="edit(false)" />
      </div>
      <label class="flex items-start gap-2">
        <input
          type="checkbox" class="mt-1" :checked="data.allowDeviceEdits" :aria-disabled="busy"
          @click.prevent="save(data.rule, !data.allowDeviceEdits)"
        />
        <span>
          Allow the primary server to edit fallback rules
          <span v-if="saving === 'permission'" role="status" class="block text-xs text-muted">Saving permission…</span>
          <span v-else class="block text-xs text-muted">Applies immediately. Start <code>everyplace mcp</code> or <code>everyplace gateway</code> with <code class="whitespace-nowrap">--manage-claude-fallback</code> to let agents make approved changes.</span>
        </span>
      </label>
    </template>
  </section>
</template>
