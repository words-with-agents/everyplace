<script setup lang="ts">
import { diagnose } from "../../../shared/doctor"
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

const setup = ref<InstanceType<typeof ChatSetup>>()
const now = useClock(15_000)
const machines = computed(() => props.workspace.machines)
const online = computed(() => machines.value.filter((m) => now.value.getTime() - m.lastSeen < 120_000).length)
const current = computed(() => machines.value.filter((m) => m.revision >= props.workspace.revision).length)
const findings = computed(() => diagnose(props.workspace, now.value.getTime()))
const checked = computed(() => machines.value.filter(m => m.doctor?.result).length)
const count = (kind: string) => props.workspace.items.filter((item) => item.kind === kind).length

const steps = computed(() => [
  {
    done: count("skill") > 0,
    title: "Add a skill",
    text: "Write one or import one you already use.",
    view: "add-skill" as const,
  },
  {
    done: count("connection") > 0,
    title: "Connect an app",
    text: "Choose an app or paste a connection address.",
    view: "connections" as const,
  },
])
const remaining = computed(() => steps.value.filter((step) => !step.done).length)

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
  { label: "Skills", value: count("skill"), hint: "In this workspace", view: "skills" as const },
  { label: "Connections", value: count("connection"), hint: "Saved apps", view: "connections" as const },
])
</script>

<template>
  <div
    class="mx-auto flex w-full flex-col gap-9"
    :class="machines.length ? 'max-w-[45rem]' : 'my-auto max-w-[38rem]'"
  >
    <PageHeader :title="workspace.name">
      <CopyPrompt action="home" :workspace="workspace" />
    </PageHeader>

    <div v-if="machines.length" class="grid grid-cols-2 gap-y-4 sm:grid-cols-4">
      <button
        v-for="stat in stats"
        :key="stat.label"
        type="button"
        class="flex cursor-pointer flex-col items-start gap-1 text-left outline-none transition-colors hover:text-highlighted focus-visible:ring-2 focus-visible:ring-inverted/40"
        @click="emit('go', stat.view)"
      >
        <span class="text-xs text-muted">{{ stat.label }}</span>
        <span class="text-2xl font-semibold tabular-nums tracking-tight">{{ stat.value }}</span>
        <span class="text-xs text-dimmed">{{ stat.hint }}</span>
      </button>
    </div>

    <button v-if="machines.length" type="button" class="everyplace-row gap-3 border-y border-default py-3" @click="emit('go', 'doctor')">
      <UiIcon name="i-mingcute-stethoscope-line" :class="findings.length ? 'text-warning' : 'text-muted'" />
      <span class="flex-1 text-sm">
        <span class="block font-medium">Doctor · {{ checked }} of {{ machines.length }} checked</span>
        <span class="text-muted">{{ findings[0]?.title ?? "Compare skills, model routes and MCP settings" }}</span>
      </span>
      <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
    </button>

    <section>
      <div class="mb-3 flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold">Where do you work?</h2>
        <a href="/docs" class="text-xs text-muted underline underline-offset-4">How sync works</a>
      </div>
      <ul class="divide-y divide-default border-y border-default">
        <li v-for="(chat, name) in chats" :key="name" class="flex items-center gap-4 py-4">
          <UiIcon :name="chat.icon" class="size-5 shrink-0" />
          <div class="min-w-0 flex-1 text-sm">
            <h3 class="font-medium">{{ name }}</h3>
            <p class="text-muted">Copy a prompt or connect your library.</p>
          </div>
          <UiButton class="rounded-full" variant="outline" size="sm" :label="`Use in ${name}`" @click="setup?.open(name)" />
        </li>
        <li class="flex flex-wrap items-center gap-4 py-4">
          <UiIcon name="i-lucide-monitor" class="size-5 shrink-0" />
          <div class="min-w-0 flex-1 text-sm">
            <h3 class="font-medium">Claude Code &amp; Codex</h3>
            <p class="text-muted">Sync files on paired computers with the Everyplace watcher.</p>
          </div>
          <SyncButton v-if="machines.length" :workspace-id="workspace.id" @refresh="emit('refresh')" />
          <UiButton v-else class="rounded-full" variant="outline" size="sm" label="Pair computer" @click="emit('go', 'computers')" />
        </li>
      </ul>
      <ChatSetup ref="setup" :workspace="workspace" @refresh="emit('refresh')" />
    </section>

    <section v-show="remaining" class="flex flex-col gap-3">
      <div class="flex items-baseline justify-between gap-4">
        <h2 class="text-sm font-semibold">Getting started</h2>
        <span class="text-xs text-muted tabular-nums">{{ steps.length - remaining }} of {{ steps.length }} done</span>
      </div>
      <ol>
        <li v-for="(step, index) in steps" :key="step.title">
          <button type="button" class="everyplace-row gap-4 py-3.5" @click="emit('go', step.view)">
            <span class="grid size-7 shrink-0 place-items-center rounded-full bg-elevated text-xs font-medium text-muted tabular-nums">
              <template v-if="step.done">
                <UiIcon name="i-lucide-check" class="text-success" />
                <span class="sr-only">Done</span>
              </template>
              <span v-else aria-hidden="true">{{ index + 1 }}</span>
            </span>
            <span class="min-w-0 flex-1">
              <span class="block font-medium" :class="step.done && 'text-dimmed'">{{ step.title }}</span>
              <span class="mt-0.5 block text-[13px] text-dimmed">{{ step.text }}</span>
            </span>
            <UiIcon name="i-lucide-arrow-right" class="text-dimmed" />
          </button>
        </li>
      </ol>
      <div v-show="!count('connection')" class="flex flex-wrap items-center justify-between gap-3 border-t border-default pt-4">
        <p class="text-sm text-muted">Already using Executor? Bring over your apps and skills.</p>
        <ExecutorImport :workspace="workspace" @refresh="emit('refresh')" />
      </div>
    </section>

    <section v-if="machines.length" class="flex flex-col gap-3">
      <div class="flex items-baseline justify-between">
        <h2 class="text-sm font-semibold">Computers</h2>
        <UiButton class="rounded-full" variant="ghost" size="sm" label="Manage" @click="emit('go', 'computers')" />
      </div>
      <ul>
        <li v-for="machine in machines" :key="machine.id" class="flex flex-wrap items-center gap-x-4 gap-y-2 py-3.5">
          <UiIcon name="i-lucide-monitor" class="text-muted" />
          <span class="min-w-0 flex-1 truncate text-sm font-medium">{{ machine.name }}</span>
          <MachineStatus :machine="machine" :revision="workspace.revision" />
        </li>
      </ul>
    </section>

    <JobMap :machines="machines" />
  </div>
</template>
