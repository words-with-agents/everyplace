<script setup lang="ts">
import { safeParse } from "valibot"
import { efforts, families, ModelDefaults, ModelTarget, verbosities, type ModelRule } from "../../../shared/model-settings"
import type { WorkspaceDetail } from "../Workspace.vue"
import PageHeader from "./PageHeader.vue"

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))
const rules = computed(() => props.workspace.modelRules ?? [])
const fields = [
  ["contextWindow", "Context window"], ["autoCompact", "Auto-compact at"], ["toolOutput", "Tool output"],
] as const
const status = {
  off: "Using Codex defaults",
  applied: "Catalog installed",
  missing: "Set up Codex on this computer first.",
  conflict: "Local edits or an existing catalog prevented sync. Check config.toml.",
  unavailable: "Couldn’t read or update the Codex catalog. Check the local installation.",
  unsupported: "No model settings applied. Check the selected models and supported settings.",
}
const label = (target: string) => target.startsWith("gpt-") ? target : target[0]!.toUpperCase() + target.slice(1)
const display = (n?: number) => n?.toLocaleString("en-US") ?? "—"
const editing = ref(false)
const busy = ref(false)
const error = ref("")
const revision = ref(0)
const machineId = ref("")
const family = ref("astra")
const exact = ref("")
const target = computed(() => family.value || exact.value.trim())
const local = ref(false)
const draft = ref<Record<string, string | number>>({})
const existing = computed(() => rules.value.find(r => r.machineId === (machineId.value || null) && r.target === target.value))

function loadDefaults(rule?: ModelRule) {
  local.value = rule?.defaults === null
  draft.value = { reasoning: "", verbosity: "", ...rule?.defaults }
  error.value = ""
}

watch([machineId, target], () => {
  if (editing.value) loadDefaults(existing.value)
}, { flush: "sync" })

function open(rule?: ModelRule) {
  revision.value = props.workspace.revision
  machineId.value = rule?.machineId ?? ""
  family.value = rule?.target.startsWith("gpt-") ? "" : rule?.target ?? "astra"
  exact.value = family.value ? "" : rule?.target ?? ""
  loadDefaults(rule ?? existing.value)
  editing.value = true
}

async function save(remove = false) {
  error.value = ""
  if (!safeParse(ModelTarget, target.value).success) {
    error.value = "Enter a Codex model ID such as gpt-6.3-astra."
    return
  }
  const defaults = Object.fromEntries(Object.entries(draft.value).filter(([, value]) => value !== ""))
  const useLocal = !!machineId.value && local.value
  if (!remove && !useLocal) {
    const checked = safeParse(ModelDefaults, defaults)
    if (!checked.success) {
      error.value = checked.issues[0]?.message ?? "Check your settings."
      return
    }
  }
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/models`, {
      method: "POST",
      body: { revision: revision.value, machineId: machineId.value || null, target: target.value, defaults: remove || useLocal ? null : defaults, remove },
    })
    await props.refresh()
    editing.value = false
  } catch (e) {
    error.value = (e as { statusCode?: number }).statusCode === 409
      ? "The workspace changed. Close this form and reopen the settings."
      : "Couldn’t save model settings. Try again."
    await props.refresh()
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="flex max-w-3xl flex-col gap-8 text-sm">
    <PageHeader title="Models">
      <UiButton label="Add settings" icon="i-lucide-plus" @click="open()" />
    </PageHeader>
    <section>
      <h2 class="flex items-center gap-2 text-base font-semibold"><UiIcon name="i-simple-icons-openai" /> Codex defaults</h2>
      <p class="mt-1 mb-4 text-muted">Each computer builds a local catalog on sync. Restart Codex or its app server to load changes.</p>
      <div v-if="!rules.length" class="rounded-lg border border-default p-5">
        <h3 class="font-medium">Limit Astra to 271,000 tokens</h3>
        <p class="mt-1 mb-3 text-muted">Set a window for every Astra model and leave the other models alone.</p>
        <UiButton variant="outline" label="Set up Astra" @click="open({ target: 'astra', machineId: null, defaults: { contextWindow: 271000 } })" />
      </div>
      <button v-for="rule in rules" :key="rule.target + rule.machineId" class="flex w-full items-center gap-3 border-t border-default py-4 text-left hover:bg-muted" @click="open(rule)">
        <span class="min-w-0 flex-1">
          <span class="font-medium wrap-anywhere">{{ label(rule.target) }} · {{ rule.machineId ? names.get(rule.machineId) : 'Workspace' }}</span>
          <span class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
            <template v-if="rule.defaults">
              <template v-for="[key, title] in fields" :key="key"><span v-if="rule.defaults[key]">{{ title }} {{ display(rule.defaults[key]) }}</span></template>
              <span v-if="rule.defaults.reasoning">Reasoning {{ rule.defaults.reasoning }}</span>
              <span v-if="rule.defaults.verbosity">Verbosity {{ rule.defaults.verbosity }}</span>
            </template>
            <span v-else>Use local defaults</span>
          </span>
        </span>
        <UiIcon name="i-lucide-pencil" class="text-muted" />
      </button>
    </section>
    <section>
      <h2 class="font-semibold">Last reported by each computer</h2>
      <p class="mt-1 mb-4 text-muted">Includes local config.toml overrides. A project or session can still change these defaults.</p>
      <p v-if="!workspace.machines.length" class="text-muted">Pair a computer to see its settings after sync.</p>
      <div v-for="machine in workspace.machines" :key="machine.id" class="border-t border-default py-4">
        <div class="flex flex-wrap justify-between gap-2">
          <h3 class="font-medium wrap-anywhere">{{ machine.name }}</h3>
          <span class="text-xs text-muted">{{ machine.revision < workspace.revision ? 'Waiting for sync' : machine.modelReport ? status[machine.modelReport.status] : 'Sync with the latest Everyplace CLI' }}</span>
        </div>
        <p v-if="machine.modelReport?.unmatchedTargets?.length" class="mt-2 text-xs text-muted wrap-anywhere">
          Not in this computer’s catalog: {{ machine.modelReport.unmatchedTargets.map(label).join(', ') }}
        </p>
        <div v-for="m in machine.modelReport?.models" :key="m.slug" class="mt-3 text-xs">
          <strong class="font-mono font-medium wrap-anywhere">{{ m.slug }}</strong>
          <div class="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-muted tabular-nums">
            <span>Window {{ display(m.contextWindow) }}</span><span>Usable {{ display(m.usableTokens) }}</span>
            <span>Compact {{ display(m.autoCompact) }}</span><span>Tool {{ display(m.toolOutput) }}</span>
            <span v-if="m.reasoning">Reasoning {{ m.reasoning }}</span><span v-if="m.verbosity">Verbosity {{ m.verbosity }}</span>
          </div>
        </div>
      </div>
    </section>
    <UiModal v-model:open="editing" title="Codex model settings" description="A model ID takes priority over its family. Computer settings replace workspace defaults for the same selection.">
      <template #body>
        <form id="model-settings" class="flex flex-col gap-4 text-sm" @submit.prevent="save()">
          <label>Apply to
            <select v-model="machineId" class="mt-1 w-full" data-slot="select-trigger">
              <option value="">Entire workspace</option>
              <option v-for="machine in workspace.machines" :key="machine.id" :value="machine.id">{{ machine.name }}</option>
            </select>
          </label>
          <label>Model family
            <select v-model="family" class="mt-1 w-full" data-slot="select-trigger">
              <option v-for="name in families" :key="name" :value="name">{{ label(name) }}</option>
              <option value="">One model ID</option>
            </select>
          </label>
          <UiInput v-if="!family" v-model="exact" aria-label="Model ID" placeholder="gpt-6.3-astra" required />
          <label v-if="machineId" class="flex items-center gap-2"><input v-model="local" type="checkbox" /> Use local defaults on this computer</label>
          <template v-if="!machineId || !local">
            <div class="grid gap-3 sm:grid-cols-3">
              <label v-for="[key, title] in fields" :key="key">{{ title }}
                <input v-model.number="draft[key]" class="mt-1 block w-full rounded-md border border-default bg-default px-2 py-1.5" type="number" min="1" max="10000000" step="1" placeholder="Default" />
              </label>
            </div>
            <p class="text-xs text-muted">All limits are in tokens. Codex caps auto-compaction at 90% of the window. Blank fields keep provider defaults.</p>
            <div class="grid grid-cols-2 gap-3">
              <label v-for="[key, options] in [['reasoning', efforts], ['verbosity', verbosities]] as const" :key="key" class="capitalize">{{ key }}
                <select v-model="draft[key]" class="mt-1 w-full normal-case" data-slot="select-trigger">
                  <option value="">Default</option>
                  <option v-for="option in options" :key="option" :value="option">{{ option }}</option>
                </select>
              </label>
            </div>
          </template>
          <p v-if="error" role="alert" class="text-error">{{ error }}</p>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UiButton v-if="existing" variant="ghost" class="mr-auto text-error" label="Remove" :disabled="busy" @click="save(true)" />
          <UiButton variant="ghost" label="Cancel" @click="editing = false" />
          <UiButton type="submit" form="model-settings" :loading="busy" :label="existing ? 'Update settings' : 'Save settings'" />
        </div>
      </template>
    </UiModal>
  </div>
</template>
