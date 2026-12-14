<script setup lang="ts">
import { deviceRules, modelRuleFor, type ModelRule, type ModelStatus } from "../../../shared/model-settings"
import type { WorkspaceDetail } from "../Workspace.vue"
import ModelEditor from "./ModelEditor.vue"
import PageHeader from "./PageHeader.vue"

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))
const rules = computed(() => props.workspace.modelRules ?? [])
const fields = [
  ["contextWindow", "Context window"], ["autoCompact", "Auto-compact at"], ["toolOutput", "Tool output"],
  ["reasoning", "Reasoning"], ["verbosity", "Verbosity"],
] as const
const status = {
  off: "Using Codex defaults",
  applied: "Catalog installed",
  missing: "Set up Codex on this computer first.",
  conflict: "Local edits or an existing catalog prevented sync. Check config.toml.",
  unavailable: "Couldn’t read or update the Codex catalog. Check the local installation.",
  unsupported: "No settings applied. Check the selected models and supported settings.",
}
const label = (target: string) => target.startsWith("gpt-") ? target : target[0]!.toUpperCase() + target.slice(1)
const display = (n: number | string | undefined) => n?.toLocaleString("en-US") ?? "—"
const editor = ref<{ rule?: ModelRule; preset: boolean }>()
const add = useTemplateRef("add")

function reported(models: ModelStatus["models"], machine: string) {
  const settings = deviceRules(rules.value, machine)
  return models.map(m => ({ ...m, requested: modelRuleFor(settings, m.slug) }))
}
const reports = computed(() => props.workspace.machines.map(machine => {
  const waiting = machine.revision < props.workspace.revision
  const report = machine.modelReport
  const warning = report && !waiting && !["off", "applied"].includes(report.status)
  return {
    id: machine.id, name: machine.name, warning,
    message: waiting ? "Waiting for sync" : report ? status[report.status] : "Sync with the latest Everyplace CLI",
    missing: !waiting && report?.unmatchedTargets?.map(label).join(", "),
    incompatible: !waiting && report?.incompatibleModels?.join(", "),
    models: !waiting && report ? reported(report.models, machine.id) : [],
  }
}))
</script>

<template>
  <div class="flex max-w-3xl flex-col gap-8 text-sm">
    <PageHeader title="Models">
      <UiButton ref="add" label="Add settings" icon="i-lucide-plus" @click="editor = { preset: false }" />
    </PageHeader>
    <section>
      <h2 class="flex items-center gap-2 text-base font-semibold"><UiIcon name="i-simple-icons-openai" /> Codex defaults</h2>
      <p class="mt-1 text-muted">Start a new thread or fork the current one to use the latest limits.</p>
      <p class="mt-1 mb-4 text-muted">Watch checks for new models every five minutes without using your saved Codex sign-in. If your model list requires sign-in, <a href="/docs#codex-models" target="_blank" rel="noreferrer" class="underline">refresh it manually</a> on this computer.</p>
      <div v-if="!rules.length" class="border-t border-default pt-4">
        <h3 class="font-medium">Limit Astra to 271,000 tokens</h3>
        <p class="mt-1 mb-3 text-muted">Set a window for every Astra model and leave the other models alone.</p>
        <UiButton variant="outline" label="Set up Astra" @click="editor = { preset: true }" />
      </div>
      <div v-for="rule in rules" :key="rule.target + rule.machineId" class="border-t border-default">
        <button class="everyplace-row gap-3 py-3" @click="editor = { rule, preset: false }">
          <span class="min-w-0 flex-1">
            <span class="sr-only">Edit settings for </span>
            <span class="font-medium wrap-anywhere">{{ label(rule.target) }} · {{ rule.machineId ? names.get(rule.machineId) : 'Workspace' }}</span>
            <span class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted tabular-nums">
              <template v-if="rule.defaults">
                <template v-for="[key, title] in fields" :key="key"><span v-if="rule.defaults[key]">{{ title }} {{ display(rule.defaults[key]) }}</span></template>
              </template>
              <span v-else>Use local defaults</span>
            </span>
          </span>
          <UiIcon name="i-lucide-pencil" class="text-muted" />
        </button>
      </div>
    </section>
    <section>
      <h2 class="text-base font-semibold">Last reported by each computer</h2>
      <p class="mt-1 mb-4 text-muted">Includes local config.toml overrides. A project or session can still change these defaults.</p>
      <p v-if="!reports.length" class="text-muted">Pair a computer to see its settings after sync.</p>
      <div v-for="report in reports" :key="report.id" class="border-t border-default py-4">
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="font-medium wrap-anywhere">{{ report.name }}</h3>
          <span v-if="!report.warning" class="text-xs text-muted">{{ report.message }}</span>
        </div>
        <p v-if="report.warning || report.missing" class="mt-2 flex items-start gap-2 text-sm text-error">
          <UiIcon name="i-lucide-triangle-alert" class="mt-0.5 shrink-0" />
          <span class="wrap-anywhere">{{ report.warning ? report.message : '' }} {{ report.missing ? `Missing from this catalog: ${report.missing}` : '' }}</span>
        </p>
        <p v-if="report.incompatible" class="mt-2 text-sm text-error wrap-anywhere">Selected settings not supported by: {{ report.incompatible }}</p>
        <div v-if="report.models.length" class="mt-3 grid grid-cols-2 gap-x-4 text-xs tabular-nums sm:grid-cols-3 lg:grid-cols-6">
          <div v-for="m in report.models" :key="m.slug" class="col-span-full grid grid-cols-subgrid gap-y-2 border-b border-default py-3 last:border-none">
            <strong class="order-first col-span-full font-mono font-medium wrap-anywhere">{{ m.slug }}</strong>
            <div v-for="[key, title] in fields" :key="key" :class="key === 'contextWindow' ? 'order-first' : 'order-last'">
              <span class="block text-muted">{{ title }}</span>
              <span class="font-medium">{{ display(m[key]) }}</span>
              <span v-if="m.requested?.[key] && m[key] !== undefined && m.requested[key] !== m[key]" class="block text-muted">Requested {{ display(m.requested[key]) }}</span>
            </div>
            <div><span class="block text-muted">Usable tokens</span><span class="font-medium">{{ display(m.usableTokens) }}</span></div>
          </div>
        </div>
      </div>
    </section>
    <ModelEditor v-if="editor" v-bind="editor" :workspace="workspace" :refresh="refresh" :fallback-focus="() => add?.$el.focus()" @close="editor = undefined" />
  </div>
</template>
