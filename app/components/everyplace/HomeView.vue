<script setup lang="ts">
import { diagnoseItems, diagnoseMachines, mergeFindings } from "../../../shared/doctor"
import { chats } from "~~/shared/chat"
import ChatSetup from "./ChatSetup.vue"
import SyncButton from "./SyncButton.vue"
import PageHeader from "./PageHeader.vue"
import CopyPrompt from "./CopyPrompt.vue"
// Home answers two questions: is every computer current, and what's left to set up in this workspace.
import type { View, WorkspaceDetail } from "../Workspace.vue"
import MachineStatus from "./MachineStatus.vue"
import ExecutorImport from "./ExecutorImport.vue"
import JobMap from "./JobMap.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ go: [view: View]; refresh: [] }>()

if (import.meta.server) prioritizeText(injectHead())

const setup = ref<InstanceType<typeof ChatSetup>>()
const now = useClock(15_000)
const machines = useScopedMachines(() => props.workspace)
const online = computed(() => machines.value.filter((m) => now.value.getTime() - m.lastSeen < 120_000).length)
const current = computed(() => machines.value.filter((m) => m.revision >= props.workspace.revision).length)
const items = computed(() => props.workspace.items)
const itemFindings = computed(() => diagnoseItems(items.value))
const machineFindings = computed(() => diagnoseMachines({ revision: props.workspace.revision, items: items.value, machines: machines.value }, now.value.getTime()))
const findings = computed(() => mergeFindings(machineFindings.value, itemFindings.value))
const checked = computed(() => machines.value.filter(m => m.doctor?.result).length)
const itemCounts = computed(() => {
  const counts: Record<string, number> = {}
  for (const item of items.value) counts[item.kind] = (counts[item.kind] ?? 0) + 1
  return counts
})
const count = (kind: string) => itemCounts.value[kind] ?? 0

const pending = computed(() => [
  { done: count("skill") > 0, title: "Add a skill", view: "add-skill" as const },
  { done: count("connection") > 0, title: "Connect an app", view: "connections" as const },
].filter((step) => !step.done))
const stats = computed(() => [
  {
    label: "Computers",
    value: machines.value.length,
    hint: machines.value.length ? `${online.value} online` : "None paired",
    view: "computers" as const,
  },
  {
    label: "Up to date",
    value: machines.value.length ? `${current.value}/${machines.value.length}` : "–",
    hint: `Revision ${props.workspace.revision}`,
    view: "computers" as const,
  },
  { label: "Skills", value: count("skill"), view: "skills" as const },
  { label: "Connections", value: count("connection"), view: "connections" as const },
])
</script>

<template>
  <div class="flex flex-col gap-6">
    <PageHeader :title="workspace.name">
      <CopyPrompt action="home" :workspace="workspace" />
    </PageHeader>

    <div v-if="machines.length" class="grid grid-cols-2 gap-y-4 sm:grid-cols-4">
      <button
        v-for="stat in stats"
        :key="stat.label"
        type="button"
        class="flex cursor-pointer flex-col items-start gap-1 text-left outline-none transition-colors hover:text-action focus-visible:ring-2 focus-visible:ring-inverted"
        @click="emit('go', stat.view)"
      >
        <span class="text-sm text-muted">{{ stat.label }}</span>
        <span class="text-2xl font-semibold tabular-nums tracking-tight">{{ stat.value }}</span>
        <span v-if="stat.hint" class="text-xs text-dimmed">{{ stat.hint }}</span>
      </button>
    </div>

    <button v-if="machines.length" type="button" class="everyplace-row gap-3 border-y border-default py-3" @click="emit('go', 'doctor')">
      <UiIcon name="i-mingcute-stethoscope-line" :class="findings.length ? 'text-warning' : 'text-muted'" />
      <span class="min-w-0 flex-1">
        <span class="block font-medium tabular-nums">Doctor · {{ checked }} of {{ machines.length }} checked</span>
        <span v-if="findings[0]" class="block text-muted wrap-anywhere">{{ findings[0].title }}</span>
      </span>
      <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
    </button>

    <section v-show="pending.length" class="flex flex-col gap-2">
      <h2 class="text-lg font-semibold">Getting started</h2>
      <ul>
        <li v-for="step in pending" :key="step.title">
          <button type="button" class="everyplace-row gap-3 py-3 font-medium text-action" @click="emit('go', step.view)">
            <span class="flex-1">{{ step.title }}</span>
            <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
          </button>
        </li>
      </ul>
      <div v-show="!count('connection')" class="border-t border-default pt-4">
        <ExecutorImport :workspace="workspace" @refresh="emit('refresh')" />
      </div>
    </section>

    <section v-if="machines.length" class="flex flex-col gap-3">
      <div class="flex items-baseline justify-between">
        <h2 class="text-lg font-semibold">Computers</h2>
        <UiButton class="rounded-full" variant="ghost" size="sm" label="Manage" @click="emit('go', 'computers')" />
      </div>
      <ul>
        <li v-for="machine in machines" :key="machine.id" class="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 sm:grid-cols-[auto_1fr_auto] py-3">
          <UiIcon name="i-lucide-monitor" class="text-muted" />
          <span class="min-w-0 wrap-anywhere text-sm font-medium">{{ machine.name }}</span>
          <MachineStatus class="col-start-2 sm:col-start-3" :machine="machine" :revision="workspace.revision" />
        </li>
      </ul>
    </section>

    <section class="flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-lg font-semibold">Use your library</h2>
        <a href="/docs" class="text-sm text-muted underline underline-offset-4">How sync works</a>
      </div>
      <ul class="divide-y divide-default border-y border-default">
        <li v-for="(chat, name) in chats" :key="name">
          <button type="button" class="everyplace-row gap-3 py-3 font-medium" @click="setup?.open(name)">
            <UiIcon :name="chat.icon" class="size-5" />
            <span><span class="sr-only">Use in </span>{{ name }}</span>
            <UiIcon name="i-lucide-arrow-right" class="ml-auto text-muted" />
          </button>
        </li>
        <li class="flex flex-wrap items-center gap-4 py-4">
          <UiIcon name="i-lucide-monitor" class="size-5 shrink-0" />
          <div class="min-w-0 flex-1 text-sm">
            <h3 class="font-medium">Claude Code &amp; Codex</h3>
            <p class="text-xs text-muted">Sync files on paired computers.</p>
          </div>
          <SyncButton v-if="machines.length" label="Sync all computers" :workspace-id="workspace.id" @refresh="emit('refresh')" />
          <UiButton v-else class="rounded-full" variant="outline" size="sm" label="Pair computer" @click="emit('go', 'computers')" />
        </li>
      </ul>
      <ChatSetup ref="setup" :workspace="workspace" @refresh="emit('refresh')" />
    </section>

    <JobMap :machines="machines" />
  </div>
</template>
