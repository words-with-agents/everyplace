<script setup lang="ts">
import { defineAsyncComponent } from "vue"
import { deviceRules, modelRuleFor, type ModelRule, type ModelStatus } from "../../../shared/model-settings"
import type { WorkspaceDetail } from "../../../shared/workspace"
import ComputerScope from "./ComputerScope.vue"
import PageHeader from "./PageHeader.vue"

const ModelEditor = defineAsyncComponent(() => import("./ModelEditor.vue"))

const props = defineProps<{ workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const { groups, toggle, versions } = useModelChoices(props.workspace.id, () => props.workspace.machines)
const pinned = computed(() => groups.value.flatMap(group => group.models.filter(m => m.selected && m.selected !== m.options[0])))
function followLatest() {
  for (const model of pinned.value) delete versions.value[model.key]
}
const names = computed(() => new Map(props.workspace.machines.map(m => [m.id, m.name])))
const scope = useComputerScope()
const machines = useScopedMachines(() => props.workspace)
const skillsOnly = computed(() => scope.value && machines.value[0]?.skillsOnly)
const rules = computed(() => (props.workspace.modelRules ?? []).filter(r => !scope.value || !r.machineId || r.machineId === scope.value))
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
const reports = computed(() => machines.value.map(machine => {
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
  <div class="flex flex-col gap-6 text-sm">
    <PageHeader title="Models">
      <ComputerScope v-if="workspace.machines.length" :workspace="workspace" />
      <UiButton v-if="!skillsOnly" ref="add" label="Add settings" icon="i-lucide-plus" @click="editor = { preset: false }" />
    </PageHeader>
    <p class="max-w-[65ch] text-muted">Choose the versions offered in new tasks and webhooks in this browser. The list includes known Claude models and versions reported by your computers. Existing runs keep their settings.</p>
    <section v-if="pinned.length" class="rounded-xl bg-muted p-4">
      <h2 class="mb-2 font-medium">Pinned versions in your model pickers</h2>
      <p v-for="model in pinned" :key="model.key" class="text-xs text-muted">{{ model.selected }} → {{ model.options[0] }}</p>
      <UiButton class="mt-3" size="sm" variant="outline" label="Use latest versions" @click="followLatest" />
    </section>
    <section v-for="group in groups" :key="group.provider">
      <div class="mb-1 flex items-center gap-4 text-xs text-muted">
        <h2 class="flex flex-1 items-center gap-2 text-sm font-medium"><UiIcon :name="group.icon" />{{ group.name }}</h2>
        <span class="w-56 max-sm:hidden">Version to use</span>
        <span>Show</span>
      </div>
      <div v-for="model in group.models" :key="model.key" class="flex flex-wrap items-center gap-3 border-b border-default py-3 last:border-0">
        <div class="min-w-0 flex-1 font-medium" :class="!model.show && 'text-muted'">{{ model.name }}</div>
        <select v-model="versions[model.key]" :aria-label="model.name + ' version'" :disabled="!model.show" class="w-56 max-w-[55%] rounded-lg border border-default bg-default p-2 text-xs disabled:opacity-50">
          <option :value="undefined">Latest · {{ model.options[0] }}</option>
          <option v-if="model.selected && !model.options.includes(model.selected)" :value="model.selected">{{ model.selected }} · No recent reports</option>
          <option v-for="id in model.options" :key="id" :value="id">{{ id }}</option>
        </select>
        <button type="button" class="grid size-10 place-items-center" role="switch" :aria-checked="model.show" :aria-label="'Show ' + model.name + ' in pickers'" @click="toggle(model.key)">
          <span class="flex h-5 w-9 rounded-full p-0.5" :class="model.show ? 'justify-end bg-inverted' : 'bg-accented'">
            <span class="size-4 rounded-full bg-default" />
          </span>
        </button>
      </div>
    </section>
    <p v-if="skillsOnly" class="text-muted">This computer syncs skills only. Switch to All computers to edit shared model settings.</p>
    <section v-else class="flex flex-col gap-3">
      <h2 class="flex items-center gap-2 text-lg font-semibold"><UiIcon name="i-simple-icons-openai" /> Codex defaults</h2>
      <div>
        <div v-if="!rules.length" class="flex flex-wrap items-center justify-between gap-3 border-y border-default py-3">
          <p>Limit every Astra model to 271,000 tokens</p>
          <UiButton variant="outline" label="Set up Astra" @click="editor = { preset: true }" />
        </div>
        <div v-for="rule in rules" :key="rule.target + rule.machineId" class="border-t border-default last:border-b">
          <button class="everyplace-row gap-3 py-3" @click="editor = { rule, preset: false }">
            <span class="min-w-0 flex-1">
              <span class="sr-only">Edit settings for </span>
              <span class="font-medium wrap-anywhere">{{ label(rule.target) }} · {{ rule.machineId ? names.get(rule.machineId) : 'Profile' }}</span>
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
      </div>
      <p class="text-xs text-muted">New limits apply when you start or fork a thread.</p>
      <details class="text-xs text-muted">
        <summary class="w-fit cursor-pointer pointer-coarse:py-3">How Watch finds new models</summary>
        <p class="mt-2 max-w-[65ch]">Watch checks for new models every five minutes without using your saved Codex sign-in. If your model list requires sign-in, <a href="/docs#codex-models" target="_blank" rel="noreferrer" class="underline">refresh it manually</a> on this computer.</p>
      </details>
    </section>
    <section v-if="!skillsOnly" class="flex flex-col gap-3">
      <div class="flex flex-col gap-1">
        <h2 class="text-lg font-semibold">{{ scope ? "Last reported settings" : "Last reported by each computer" }}</h2>
        <p class="text-xs text-muted">Includes local config.toml overrides. A project or session can still change these defaults.</p>
      </div>
      <p v-if="!reports.length" class="text-muted">Pair a computer to see its settings after sync.</p>
      <div v-for="report in reports" :key="report.id" class="border-t border-default pt-4">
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
    <ModelEditor v-if="editor" v-bind="editor" :workspace="workspace" :refresh="refresh" :fallback-focus="() => add?.$el" @close="editor = undefined" />
  </div>
</template>
