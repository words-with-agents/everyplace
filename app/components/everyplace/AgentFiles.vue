<script setup lang="ts">
// One computer's global instruction file and memory for each agent, as its last sync reported them.
// Memory is read-only here: the agent writes it, and the computer shares its text only when asked to.
import type { Machine, WorkspaceDetail } from "../../../shared/workspace"
import { agents, type Agent } from "../../../shared/agents"
import { readPreferenceComputer, readPreferenceName } from "../../../shared/read-preference"
import { syncCommand } from "../../utils/action-prompt"
import { bytes } from "../../utils/computer"

const props = defineProps<{ machine: Machine; workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const targets = useAgentTargets(() => props.workspace, () => emit("refresh"))

const origin = useRequestURL().origin
const archive = useRuntimeConfig().public.everyplaceCliArchive || undefined
const command = computed(() => syncCommand(props.machine.agentFiles ? "files" : "library", origin, props.workspace.id, archive))
const named = Object.fromEntries(agents.map(agent => [agent.id, agent])) as Record<Agent, typeof agents[number]>
const instructions = computed(() => props.workspace.items.filter(item => item.kind === "instruction"
  && (!item.optIn || item.name !== readPreferenceName || readPreferenceComputer(item.body) === props.machine.id)))
const entries = computed(() => props.machine.agentFiles ?? [])
const shared = computed(() => entries.value.some(entry => entry.instructions?.text !== undefined || entry.instructions?.withheld))
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const HELD = {
  symlink: "This file is a symlink, so Everyplace leaves it alone. Add your instructions to the file it points to yourself.",
  "not-a-file": "This isn't a regular file, so Everyplace leaves it alone.",
  removed: "You removed the profile instructions from this file, so Everyplace keeps them out. Turn them off and on again to add them back.",
  edited: "You edited the profile instructions in this file, so Everyplace keeps your version.",
} as const
</script>

<template>
  <section class="flex flex-col gap-4" :aria-label="`Agent files on ${machine.name}`">
    <header>
      <h2 class="text-lg font-semibold">{{ machine.name }}</h2>
      <p v-if="machine.skillsOnly" class="text-sm text-muted">This computer syncs skills only. Profile instructions are off.</p>
      <p v-else class="text-sm text-muted">Each agent's global instructions and memory on this computer.</p>
    </header>
    <p v-if="!machine.agentFiles" class="text-sm text-muted">
      This computer hasn't reported its agents' files yet. Update the CLI there and run <code class="select-all wrap-anywhere">{{ command }}</code>.
    </p>
    <p v-else-if="!entries.length" class="text-sm text-muted">No supported agent is set up on this computer.</p>
    <p v-else-if="!shared" class="rounded-lg bg-elevated px-3 py-2 text-sm text-muted">
      Showing sizes only. To read the text here, run <code class="select-all wrap-anywhere">{{ command }}</code> on this computer.
      Files that look like they hold a secret stay on the computer.
    </p>
    <article v-for="entry in entries" :key="entry.agent" class="rounded-xl border border-default p-4">
      <h3 class="flex items-center gap-2 font-medium">
        <UiIcon :name="named[entry.agent].icon" class="text-muted" />{{ named[entry.agent].name }}
        <label v-if="!machine.skillsOnly && instructions.length && entry.instructions" class="ml-auto flex items-center gap-2 text-xs font-normal text-muted">
          Profile instructions
          <UiCheckbox
            :aria-label="`Add profile instructions to ${named[entry.agent].name} on ${machine.name}`"
            :model-value="targets.enabled(machine, instructions, entry.agent)"
            :disabled="targets.saving(machine, instructions, entry.agent)"
            @update:model-value="targets.set(machine, instructions, entry.agent, !!$event)"
          />
        </label>
      </h3>
      <p v-if="entry.error" class="mt-3 text-sm text-warning">Couldn't read {{ entry.memory ? "all of " : "" }}this agent's files on this computer ({{ entry.error }}).</p>
      <dl v-if="!entry.error || entry.memory" class="mt-3 grid gap-3 text-sm">
        <div v-if="entry.instructions">
          <dt class="text-dimmed">Instructions <code class="ml-1 text-xs">{{ entry.instructions.path }}</code></dt>
          <dd v-if="entry.instructions.held" class="text-warning">{{ HELD[entry.instructions.held] }}</dd>
          <dd v-if="!entry.instructions.exists" class="text-muted">No file yet.</dd>
          <dd v-else-if="entry.instructions.bytes !== undefined" class="flex flex-col gap-2">
            <span class="text-muted">
              {{ plural(entry.instructions.lines ?? 0, "line") }} · {{ bytes(entry.instructions.bytes) }}
              <span v-if="entry.instructions.everyplace"> · includes your profile instructions</span>
            </span>
            <p v-if="entry.instructions.withheld" class="text-warning">Not shared: it looks like it holds a secret.</p>
            <pre v-else-if="entry.instructions.text !== undefined" class="max-h-80 overflow-auto rounded-lg bg-elevated p-3 text-xs whitespace-pre-wrap">{{ entry.instructions.text }}</pre>
            <span v-if="entry.instructions.truncated" class="text-xs text-dimmed">Showing the start of the file.</span>
          </dd>
        </div>
        <div>
          <dt class="text-dimmed">Memory <code v-if="entry.memory" class="ml-1 text-xs">{{ entry.memory.path }}</code></dt>
          <dd v-if="!entry.memory" class="text-muted">This agent keeps no memory files.</dd>
          <dd v-else class="flex flex-col gap-2">
            <span class="text-muted">
              <template v-if="entry.memory.files">{{ plural(entry.memory.files, "file") }} in {{ plural(entry.memory.folders, "folder") }} · {{ bytes(entry.memory.bytes) }}</template>
              <template v-else>None yet.</template>
              <template v-if="entry.memory.inInstructions"> It also saves memories in its instructions file.</template>
            </span>
            <details v-for="index in entry.memory.indexes ?? []" :key="`${index.project}/${index.file}`" class="rounded-lg bg-elevated px-3 py-2">
              <summary class="cursor-pointer text-xs"><code>{{ index.project ? `${index.project}/` : "" }}{{ index.file }}</code></summary>
              <p v-if="index.withheld" class="mt-2 text-warning">Not shared: it looks like it holds a secret.</p>
              <pre v-else-if="index.text !== undefined" class="mt-2 max-h-80 overflow-auto text-xs whitespace-pre-wrap">{{ index.text }}</pre>
              <p v-else class="mt-2 text-muted">Not shared: this report already holds as much text as it can.</p>
            </details>
          </dd>
        </div>
      </dl>
    </article>
  </section>
</template>
