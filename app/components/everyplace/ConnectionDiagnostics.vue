<script setup lang="ts">
import { useFileDialog } from "@vueuse/core"
import { checkToolListFile, MAX_TOOL_LIST_BYTES, type ToolListCheck } from "~/utils/connection-diagnostics"
import type { Item } from "../Workspace.vue"

const props = defineProps<{ connections: Item[] }>()
const server = ref(props.connections[0]?.name ?? "")
const { open: choose, onChange } = useFileDialog({ accept: ".json,application/json", multiple: false, reset: true })
const file = ref("")
const failure = ref("")
const busy = ref(false)
const result = shallowRef<ToolListCheck>()
watch(server, () => {
  file.value = ""
  failure.value = ""
  result.value = undefined
})

onChange(async files => {
  const selected = files?.[0]
  if (!selected) return
  file.value = selected.name
  failure.value = ""
  result.value = undefined
  if (selected.size > MAX_TOOL_LIST_BYTES) {
    failure.value = "Choose a file under 2 MB."
    return
  }
  busy.value = true
  try {
    result.value = await checkToolListFile(await selected.text(), server.value || undefined)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : "Couldn’t check this file."
  } finally {
    busy.value = false
  }
})

const icons = { error: "i-lucide-circle-x", warn: "i-lucide-triangle-alert", info: "i-lucide-info" }
</script>

<template>
  <div class="flex flex-col gap-3 text-sm wrap-anywhere">
    <p class="text-muted">
      Check a saved <code>tools/list</code> response against what each MCP client does with it, using
      <a href="https://ismcpok.dev/docs" target="_blank" rel="noreferrer" class="text-default underline">is-mcp-ok</a>.
      Everyplace reads only the file you choose and doesn’t contact the server, so this can’t tell you whether sign-in works.
    </p>
    <div class="flex flex-wrap items-center gap-2">
      <select v-if="connections.length > 1" v-model="server" :disabled="busy" aria-label="Connection the file belongs to" data-slot="select-trigger" class="cursor-pointer sm:w-56 pointer-coarse:min-h-11 pointer-coarse:text-base">
        <option v-for="item in connections" :key="item.id" :value="item.name">{{ item.name }}</option>
      </select>
      <UiButton variant="outline" icon="i-lucide-file-json" label="Choose tools/list JSON" :loading="busy" @click="choose()" />
      <span v-if="file" class="truncate font-mono text-xs text-muted">{{ file }}</span>
    </div>
    <p v-if="failure" role="alert" class="flex items-center gap-1 text-xs text-error">
      <UiIcon name="i-lucide-alert-circle" />{{ failure }}
    </p>
    <template v-else-if="result">
      <p role="status" class="tabular-nums">
        {{ result.tools }} {{ result.tools === 1 ? "tool" : "tools" }} ·
        {{ result.counts.error }} {{ result.counts.error === 1 ? "error" : "errors" }} ·
        {{ result.counts.warn }} {{ result.counts.warn === 1 ? "warning" : "warnings" }} ·
        {{ result.counts.info }} info
      </p>
      <ul v-if="result.rows.length" class="flex flex-col gap-3">
        <li v-for="(row, index) in result.rows" :key="index" class="flex gap-2">
          <UiIcon :name="icons[row.severity]" class="mt-0.5 shrink-0" :class="row.severity === 'error' ? 'text-error' : row.severity === 'warn' ? 'text-warning' : 'text-dimmed'" />
          <div class="min-w-0">
            <p>
              <a :href="row.docs" target="_blank" rel="noreferrer" class="font-mono text-xs underline">{{ row.code }}</a>
              <span v-if="row.tool" class="font-mono text-xs"> {{ row.tool }}</span>: {{ row.brief }}
            </p>
            <p class="text-xs text-muted">{{ row.fix }}</p>
            <p v-if="row.clients.length" class="text-xs text-dimmed">{{ row.clients.join(", ") }}</p>
          </div>
        </li>
      </ul>
      <p v-else class="text-muted">No compatibility issues found in this list.</p>
    </template>
  </div>
</template>
