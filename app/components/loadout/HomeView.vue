<script setup lang="ts">
import { chats } from "~~/shared/chat"
import ChatSetup from "./ChatSetup.vue"
import SyncButton from "./SyncButton.vue"
import type { View, WorkspaceDetail } from "../Workspace.vue"
import MachineStatus from "./MachineStatus.vue"
import JobMap from "./JobMap.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ go: [view: View]; refresh: [] }>()

const setup = ref<InstanceType<typeof ChatSetup>>()
const now = useClock(15_000)
const machines = computed(() => props.workspace.machines)
const online = computed(() => machines.value.filter((m) => now.value.getTime() - m.lastSeen < 120_000).length)
const current = computed(() => machines.value.filter((m) => m.revision >= props.workspace.revision).length)
const count = (kind: string) => props.workspace.items.filter((item) => item.kind === kind).length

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
      <p class="mt-1.5 text-sm text-muted">Use your skills, instructions and connections in a chat or on your computers.</p>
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

    <section>
      <div class="mb-3 flex items-center justify-between gap-2">
        <h2 class="text-sm font-semibold">Where do you work?</h2>
        <a href="/docs" class="text-xs text-muted underline underline-offset-4">How sync works</a>
      </div>
      <ul class="divide-y divide-default border-y border-default">
        <li v-for="(chat, name) in chats" :key="name" class="flex items-center gap-4 py-4">
          <UIcon :name="chat.icon" class="size-5 shrink-0" />
          <div class="min-w-0 flex-1 text-sm">
            <h3 class="font-medium">{{ name }}</h3>
            <p class="text-muted">Copy a prompt or connect your library.</p>
          </div>
          <UButton class="rounded-full" color="neutral" variant="outline" size="sm" :label="`Use in ${name}`" @click="setup?.open(name)" />
        </li>
        <li class="flex flex-wrap items-center gap-4 py-4">
          <UIcon name="i-lucide-monitor" class="size-5 shrink-0" />
          <div class="min-w-0 flex-1 text-sm">
            <h3 class="font-medium">Claude Code &amp; Codex</h3>
            <p class="text-muted">Sync files on paired computers with the Loadout watcher.</p>
          </div>
          <SyncButton v-if="machines.length" :workspace-id="workspace.id" @refresh="emit('refresh')" />
          <UButton v-else class="rounded-full" color="neutral" variant="outline" size="sm" label="Pair computer" @click="emit('go', 'computers')" />
        </li>
      </ul>
      <ChatSetup ref="setup" :workspace="workspace" @refresh="emit('refresh')" />
    </section>

    <section v-if="!count('skill') || !count('connection')" class="space-y-3">
      <h2 class="text-sm font-semibold">Build your library</h2>
      <div class="flex flex-wrap gap-2">
        <UButton v-if="!count('skill')" class="rounded-full" icon="i-lucide-plus" color="neutral" label="Add a skill" @click="emit('go', 'add-skill')" />
        <UButton v-if="!count('connection')" class="rounded-full" icon="i-lucide-plug" color="neutral" variant="outline" label="Connect an app" @click="emit('go', 'connections')" />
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
