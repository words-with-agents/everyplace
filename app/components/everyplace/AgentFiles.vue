<script setup lang="ts">
// One computer's global instruction file and memory for each agent, as its last sync reported them.
// Memory is read-only here: the agent writes it, and the computer shares its text only when asked to.
import type { Machine } from "../Workspace.vue"
import { bytes } from "../../utils/computer"

const props = defineProps<{ machine: Machine }>()

const AGENTS = {
  "claude-code": { name: "Claude Code", icon: "i-simple-icons-claudecode" },
  codex: { name: "Codex", icon: "i-simple-icons-openai" },
  "gemini-cli": { name: "Gemini CLI", icon: "i-simple-icons-googlegemini" },
  "antigravity-cli": { name: "Antigravity", icon: "i-simple-icons-google" },
} as const

const entries = computed(() => props.machine.agentFiles ?? [])
const shared = computed(() => entries.value.some(entry => entry.instructions?.text !== undefined || entry.instructions?.withheld))
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
</script>

<template>
  <section class="flex flex-col gap-4" :aria-label="`Agent files on ${machine.name}`">
    <header>
      <h2 class="text-lg font-semibold">{{ machine.name }}</h2>
      <p class="text-sm text-muted">Each agent's global instructions and memory on this computer.</p>
    </header>
    <p v-if="!machine.agentFiles" class="text-sm text-muted">
      This computer hasn't reported its agents' files yet. Update the CLI there and run <code>everyplace sync --watch</code>.
    </p>
    <p v-else-if="!entries.length" class="text-sm text-muted">No supported agent is set up on this computer.</p>
    <p v-else-if="!shared" class="rounded-lg bg-elevated px-3 py-2 text-sm text-muted">
      Showing sizes only. To read the text here, run <code>everyplace sync --watch --share-agent-files</code> on this computer.
      Files that look like they hold a secret stay on the computer.
    </p>
    <article v-for="entry in entries" :key="entry.agent" class="rounded-xl border border-default p-4">
      <h3 class="flex items-center gap-2 font-medium">
        <UiIcon :name="AGENTS[entry.agent].icon" class="text-muted" />{{ AGENTS[entry.agent].name }}
      </h3>
      <dl class="mt-3 grid gap-3 text-sm">
        <div v-if="entry.instructions">
          <dt class="text-dimmed">Instructions <code class="ml-1 text-xs">{{ entry.instructions.path }}</code></dt>
          <dd v-if="!entry.instructions.exists" class="text-muted">No file yet.</dd>
          <dd v-else class="flex flex-col gap-2">
            <span class="text-muted">
              {{ plural(entry.instructions.lines ?? 0, "line") }} · {{ bytes(entry.instructions.bytes ?? 0) }}
              <span v-if="entry.instructions.everyplace"> · includes your workspace instructions</span>
            </span>
            <p v-if="entry.instructions.withheld" class="text-warning">Not shared: it looks like it holds a secret.</p>
            <pre v-else-if="entry.instructions.text !== undefined" class="max-h-80 overflow-auto rounded-lg bg-elevated p-3 text-xs whitespace-pre-wrap">{{ entry.instructions.text }}</pre>
            <span v-if="entry.instructions.truncated" class="text-xs text-dimmed">Showing the first 25 KB.</span>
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
              <pre v-else class="mt-2 max-h-80 overflow-auto text-xs whitespace-pre-wrap">{{ index.text }}</pre>
            </details>
          </dd>
        </div>
      </dl>
    </article>
  </section>
</template>
