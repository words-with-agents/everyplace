<script setup lang="ts">
import { viewPath } from "../../../shared/workspace-routes"
import type { Machine, WorkspaceDetail } from "../../../shared/workspace"
import { syncStatus } from "../../utils/computer"
import ComputerDevice from "./ComputerDevice.vue"
import SyncButton from "./SyncButton.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machine: Machine | null }>()
const emit = defineEmits<{ refresh: []; machine: [id: string] }>()
const now = useClock(15_000)
const state = (machine: Machine) => syncStatus(machine, props.workspace.revision, now.value)
const summary = computed(() => {
  if (props.machine) return state(props.machine)
  const machines = props.workspace.machines
  const paused = machines.filter(m => m.conflict).length
  const ready = machines.filter(m => state(m).color === "success").length
  return ready === machines.length
    ? { label: "All computers up to date", color: "success" }
    : { label: `${ready} of ${machines.length} up to date` + (paused ? ` · ${paused} paused for local changes` : ""), color: "warning" }
})
const skills = computed(() => props.workspace.items.filter(item => item.kind === "skill").sort((a, b) => a.name.localeCompare(b.name)))
const skillAssignments = computed(() => {
  const machine = props.machine
  if (!machine) return []
  const byItem = new Map<string, Machine["exclusions"]>()
  for (const exclusion of machine.exclusions) {
    const list = byItem.get(exclusion.itemId)
    if (list) list.push(exclusion)
    else byItem.set(exclusion.itemId, [exclusion])
  }
  return skills.value.map((skill) => {
    const excluded = byItem.get(skill.id)
    const count = excluded?.length ?? 0
    let label: string
    if ((!machine.skillFiles && (skill.filePaths?.length ?? Object.keys(skill.files ?? {}).length) > 0) || (!machine.skillTargets && count > 0)) {
      label = "Update CLI"
    } else if (!count) {
      label = "Codex and Claude Code"
    } else if (count === 2) {
      label = "Not assigned"
    } else {
      label = excluded![0]?.agent === "codex" ? "Claude Code" : "Codex"
    }
    return { skill, label }
  })
})
</script>

<template>
  <section class="text-sm">
    <div class="flex items-center justify-between gap-2">
      <h1 class="computer-heading">Sync</h1>
      <SyncButton label="Sync all" :workspace-id="workspace.id" @refresh="emit('refresh')" />
    </div>
    <p class="mt-3 max-w-[65ch] text-muted">
      Computers check for changes to skills, connections, instructions and settings every 30 seconds by default.
      Sync all requests an update for every computer in {{ workspace.name }}. Offline computers catch up when they reconnect.
    </p>
    <div class="my-7 flex items-center gap-2.5 rounded-xl bg-muted p-3.5">
      <UiIcon v-if="summary.color === 'success'" name="i-lucide-cloud-check" class="text-success" />
      <UiIcon v-else name="i-lucide-cloud-sync" class="text-warning" />
      <b class="font-medium">{{ summary.label }}</b>
      <span class="ml-auto text-sm text-muted">r{{ workspace.revision }}</span>
    </div>
    <template v-if="!machine">
      <button
        v-for="m in workspace.machines" :key="m.id" type="button"
        class="flex min-h-[54px] w-full items-center gap-3 border-b border-default text-left hover:bg-muted"
        @click="emit('machine', m.id)"
      >
        <ComputerDevice :icon="m.icon" class="w-9 shrink-0" />
        <span class="min-w-0 truncate font-medium">{{ m.name }}</span>
        <span class="ml-auto max-w-1/2 text-right text-sm text-muted">{{ state(m).color === 'success' ? `r${m.revision}` : state(m).label }}</span>
        <UiIcon name="i-lucide-chevron-right" />
      </button>
    </template>
    <template v-else>
      <h2 class="text-base font-semibold">Skill assignments</h2>
      <p class="mt-1.5 wrap-anywhere text-sm text-muted">
        {{ skills.length ? `To change assignments on ${machine.name}, open a skill and choose Computers.` : "There are no skills in this profile." }}
      </p>
      <!-- The clock re-renders this view every 15 seconds. The list only depends on these two values. -->
      <dl v-memo="[workspace.id, skillAssignments]">
        <div v-for="{ skill, label } in skillAssignments" :key="skill.id" class="computer-fact">
          <dt>
            <NuxtLink :to="{ path: viewPath('skills'), query: { workspace: workspace.id, item: skill.id } }" class="hover:underline">
              {{ skill.name }}
            </NuxtLink>
          </dt>
          <dd>{{ label }}</dd>
        </div>
      </dl>
    </template>
  </section>
</template>
