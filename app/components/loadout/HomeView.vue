<script setup lang="ts">
// Home answers two questions: is every computer current, and what's left to set up in this workspace.
import type { View, WorkspaceDetail } from "../Workspace.vue"
import MachineStatus from "./MachineStatus.vue"
import ExecutorImport from "./ExecutorImport.vue"
import JobMap from "./JobMap.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ go: [view: View]; refresh: [] }>()

const now = useClock(15_000)
const machines = computed(() => props.workspace.machines)
const online = computed(() => machines.value.filter((m) => now.value.getTime() - m.lastSeen < 120_000).length)
const current = computed(() => machines.value.filter((m) => m.revision >= props.workspace.revision).length)
const count = (kind: string) => props.workspace.items.filter((item) => item.kind === kind).length

const steps = computed(() => [
  {
    done: machines.value.length > 0,
    title: "Pair a computer",
    text: "Use a one-time code here or pair over Tailscale.",
    action: "Pair computer",
    view: "computers" as const,
  },
  {
    done: count("skill") > 0,
    title: "Add a skill",
    text: "Write a task in your own words or import skills you already use.",
    action: "Add skill",
    view: "add-skill" as const,
  },
  {
    done: count("connection") > 0,
    title: "Connect an app",
    text: "Browse apps or add an MCP server address.",
    action: "Add connection",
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
  { label: "Skills", value: count("skill"), hint: "On every computer", view: "skills" as const },
  { label: "Connections", value: count("connection"), hint: "MCP servers", view: "connections" as const },
])
</script>

<template>
  <div class="flex flex-col gap-8">
    <div>
      <h1 class="text-3xl font-semibold tracking-tight">{{ workspace.name }}</h1>
      <p class="mt-1.5 text-sm text-muted">Publish a skill once and every computer in this workspace gets it.</p>
    </div>

    <div v-if="machines.length" class="grid grid-cols-2 gap-y-4 border-y border-default py-4 sm:grid-cols-4">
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

    <section v-show="remaining" class="flex flex-col gap-3">
      <div class="flex items-baseline justify-between gap-4">
        <h2 class="text-sm font-semibold">Set up {{ workspace.name }}</h2>
        <span class="text-xs text-muted tabular-nums">{{ 3 - remaining }} of 3 done</span>
      </div>
      <ol class="divide-y divide-default border-t border-default">
        <li v-for="(step, index) in steps" :key="step.title" class="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2 py-4 sm:grid-cols-[auto_1fr_auto]">
          <span
            class="grid size-7 shrink-0 place-items-center rounded-full text-xs font-medium tabular-nums"
            :class="step.done ? 'bg-inverted text-inverted' : 'border border-default text-muted'"
          >
            <UIcon v-if="step.done" name="i-lucide-check" class="size-3.5" />
            <template v-else>{{ index + 1 }}</template>
          </span>
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium" :class="step.done && 'text-muted line-through'">{{ step.title }}</p>
            <p class="text-sm text-muted">{{ step.text }}</p>
          </div>
          <UButton
            v-if="!step.done"
            class="justify-self-start rounded-full max-sm:col-start-2"
            color="neutral"
            variant="outline"
            size="sm"
            :label="step.action"
            @click="emit('go', step.view)"
          />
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
        <UButton class="rounded-full" color="neutral" variant="ghost" size="sm" label="Manage" @click="emit('go', 'computers')" />
      </div>
      <ul class="divide-y divide-default border-t border-default">
        <li v-for="machine in machines" :key="machine.id" class="flex flex-wrap items-center gap-x-4 gap-y-2 py-3.5">
          <UIcon name="i-lucide-monitor" class="size-4 text-muted" />
          <span class="min-w-0 flex-1 truncate text-sm font-medium">{{ machine.name }}</span>
          <MachineStatus :machine="machine" :revision="workspace.revision" />
        </li>
      </ul>
    </section>

    <JobMap :machines="machines" />
  </div>
</template>
