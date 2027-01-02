<script setup lang="ts">
import { is } from "valibot"
import { efforts, families, maxAutoCompact, ModelId, verbosities, type ModelRule } from "../../../shared/model-settings"
import type { WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{
  workspace: WorkspaceDetail
  refresh: () => Promise<void>
  rule?: ModelRule
  preset: boolean
  fallbackFocus: () => HTMLElement | null | undefined
}>()
const emit = defineEmits<{ close: [] }>()
const toast = useToast()
const revision = ref(props.workspace.revision)
const busy = ref<"save" | "remove">()
const confirming = ref(false)
const error = ref("")
const submitted = ref(false)
const rules = computed(() => props.workspace.modelRules ?? [])
const scopeId = useComputerScope()
const machineId = ref(props.rule ? props.rule.machineId ?? "" : scopeId.value)
const firstUnused = families.find(name => !rules.value.some(r => r.machineId === (machineId.value || null) && r.target === name))
const initial = props.rule?.target ?? (props.preset ? "astra" : firstUnused ?? "")
const family = ref(initial.startsWith("gpt-") ? "" : initial)
const exact = ref(family.value ? "" : props.rule?.target ?? "")
const target = computed(() => family.value || exact.value.trim())
const local = ref(props.rule?.defaults === null)
const useLocal = computed(() => !!machineId.value && local.value)
const draft = reactive<Record<string, string | number>>({
  reasoning: "", verbosity: "", ...props.rule?.defaults, ...(props.preset && { contextWindow: 271000 }),
})
const values = computed(() => Object.fromEntries(Object.entries(draft).filter(([, value]) => value !== "")))
const scope = computed(() => machineId.value ? props.workspace.machines.find(m => m.id === machineId.value)?.name ?? "Unpaired computer" : "Profile")
const model = computed(() => family.value ? family.value[0]!.toUpperCase() + family.value.slice(1) : exact.value)
const description = computed(() => props.rule ? `${model.value} · ${scope.value}` : "Computers apply these settings on their next sync.")
const invalid = computed(() => {
  if (!submitted.value) return
  if (!family.value && !is(ModelId, target.value))
    return { field: "slug", message: "Enter a model ID such as gpt-6.3-astra." }
  if (!props.rule && rules.value.some(r => r.machineId === (machineId.value || null) && r.target === target.value))
    return { field: "family", message: "This selection already has settings. Open its row to edit them." }
  if (useLocal.value) return
  if (!Object.keys(values.value).length)
    return { field: "contextWindow", message: "Fill in at least one setting." }
  const ceiling = maxAutoCompact(Number(draft.contextWindow))
  if (draft.contextWindow && Number(draft.autoCompact) > ceiling)
    return { field: "autoCompact", message: `Use at most ${ceiling.toLocaleString("en-US")} tokens for this window.` }
})
const form = useTemplateRef("form")
const coarsePointer = useMediaQuery("(pointer: coarse)")
const firstField = "form input:enabled, form select:enabled"
watch(family, value => {
  if (!value && !coarsePointer.value)
    form.value?.querySelector<HTMLInputElement>('[name="slug"]')?.focus()
}, { flush: "post" })
const cancel = useTemplateRef("cancel")
watch(confirming, value => {
  if (value) cancel.value?.$el.focus()
  else if (!coarsePointer.value) form.value?.querySelector<HTMLElement>(firstField)?.focus()
}, { flush: "post" })

async function save(remove = false) {
  if (busy.value) return
  error.value = ""
  submitted.value = !remove
  if (invalid.value) {
    await nextTick()
    form.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  busy.value = remove ? "remove" : "save"
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/models`, {
      method: "POST",
      body: { revision: revision.value, machineId: machineId.value || null, target: target.value, defaults: remove || useLocal.value ? null : values.value, remove },
    })
  } catch (e) {
    error.value = `Couldn’t save model settings. ${problemText(e)}`
    if ((e as { statusCode?: number }).statusCode === 409) {
      try {
        await props.refresh()
        revision.value = props.workspace.revision
        error.value = "The profile changed. Review your values and try again."
      } catch {
        error.value = "Couldn’t load the latest settings. Check your connection and try again."
      }
    }
    busy.value = undefined
    confirming.value = false
    return
  }
  try {
    await props.refresh()
  } catch {
    toast.add({ title: "Changes saved. Reload to see the latest settings.", color: "error" })
  }
  emit("close")
}
</script>

<template>
  <UiModal
    :open="true" :title="confirming ? 'Remove these settings?' : 'Codex model settings'" :description="description"
    :busy="!!busy" :fallback-focus="fallbackFocus" :initial-focus="coarsePointer ? 'content' : firstField" @update:open="!$event && !busy && emit('close')"
  >
    <template #body>
      <p v-if="confirming" class="text-sm">On the next sync, {{ machineId ? 'this computer will use the profile or local defaults' : 'computers without an override will use local defaults' }}.</p>
      <form v-else id="model-settings" ref="form" autocomplete="off" class="text-sm" @submit.prevent="save()">
        <fieldset class="flex min-w-0 flex-col gap-4" :disabled="!!busy">
          <template v-if="!rule">
            <UiFormField label="Apply to">
              <select v-model="machineId" class="pointer-coarse:min-h-11" data-slot="select-trigger" aria-describedby="scope-hint">
                <option value="">Entire profile</option>
                <option v-for="machine in workspace.machines" :key="machine.id" :value="machine.id" :disabled="machine.skillsOnly">{{ machine.name }}{{ machine.skillsOnly ? " (skills only)" : "" }}</option>
              </select>
              <span id="scope-hint" aria-hidden="true" class="text-xs text-muted">Computer settings replace profile settings for the same selection.</span>
            </UiFormField>
            <UiFormField label="Models">
              <select v-model="family" class="pointer-coarse:min-h-11" data-slot="select-trigger" :aria-invalid="invalid?.field === 'family'" :aria-describedby="invalid?.field === 'family' ? 'model-error' : 'model-hint'">
                <option v-for="name in families" :key="name" :value="name">All {{ name[0]!.toUpperCase() + name.slice(1) }} models</option>
                <option value="">One model ID</option>
              </select>
              <span id="model-hint" aria-hidden="true" class="text-xs text-muted">A model ID takes priority over its family.</span>
              <span v-if="invalid?.field === 'family'" id="model-error" role="alert" class="text-error">{{ invalid.message }}</span>
            </UiFormField>
            <UiFormField v-if="!family" label="Model ID">
              <input v-model="exact" data-slot="input" name="slug" class="font-mono" placeholder="gpt-6.3-astra" spellcheck="false" autocapitalize="none" autocorrect="off" :aria-invalid="invalid?.field === 'slug'" :aria-describedby="invalid?.field === 'slug' ? 'slug-error' : undefined" />
              <span v-if="invalid?.field === 'slug'" id="slug-error" role="alert" class="text-error">{{ invalid.message }}</span>
            </UiFormField>
          </template>
          <label v-if="machineId" class="flex cursor-pointer items-center gap-2 pointer-coarse:min-h-11">
            <UiCheckbox v-model="local" /> Use local defaults for this selection
          </label>
          <fieldset class="flex min-w-0 flex-col gap-3 disabled:opacity-50" :disabled="useLocal">
            <div class="grid gap-3 sm:grid-cols-3">
              <UiFormField v-for="[key, title] in [['contextWindow', 'Context window'], ['autoCompact', 'Auto-compact at'], ['toolOutput', 'Tool output']] as const" :key="key" :label="title">
                <input v-model.number="draft[key]" data-slot="input" :name="key" type="number" inputmode="numeric" min="1" max="10000000" step="1" placeholder="Default" :aria-invalid="invalid?.field === key" :aria-describedby="invalid?.field === key ? 'limit-error' : 'limit-hint'" />
                <span v-if="invalid?.field === key" id="limit-error" role="alert" class="text-xs text-error">{{ invalid.message }}</span>
              </UiFormField>
            </div>
            <p id="limit-hint" class="text-xs text-muted">Limits are in tokens. Auto-compaction can use up to 90% of the window. Blank fields keep provider defaults.</p>
            <div class="grid grid-cols-2 gap-3">
              <UiFormField v-for="[key, title, options] in [['reasoning', 'Reasoning', efforts], ['verbosity', 'Verbosity', verbosities]] as const" :key="key" :label="title">
                <select v-model="draft[key]" class="pointer-coarse:min-h-11" data-slot="select-trigger">
                  <option value="">Default</option>
                  <option v-for="option in options" :key="option" :value="option">{{ option }}</option>
                </select>
              </UiFormField>
            </div>
          </fieldset>
        </fieldset>
      </form>
    </template>
    <template #footer>
      <p v-if="error" role="alert" class="mb-3 text-sm text-error">{{ error }}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <UiButton v-if="rule && !confirming" variant="ghost" class="mr-auto text-error" label="Remove" :disabled="!!busy" @click="confirming = true" />
        <UiButton ref="cancel" variant="ghost" label="Cancel" :disabled="!!busy" @click="confirming ? confirming = false : emit('close')" />
        <UiButton v-if="confirming" color="error" label="Remove settings" :loading="busy === 'remove'" @click="save(true)" />
        <UiButton v-else type="submit" form="model-settings" :loading="busy === 'save'" :label="rule ? 'Update' : 'Save settings'" />
      </div>
    </template>
  </UiModal>
</template>
