<script setup lang="ts">
import { useFileDialog } from "@vueuse/core"
import type { McpReport } from "is-mcp-ok"
import mcpLogo from "is-mcp-ok/logo.svg"
import { checkToolListFile } from "~/utils/connection-diagnostics"
import type { Item } from "../Workspace.vue"

const McpClient = defineAsyncComponent(async () => {
  if (import.meta.server) return defineComponent({ render: () => null })
  const [client] = await Promise.all([import("is-mcp-ok/console"), import("is-mcp-ok/console.css")])
  return client.McpClient
})

const props = defineProps<{ connections: Item[] }>()
const server = ref(props.connections[0]?.name ?? "")
const { open: choose, onChange } = useFileDialog({ accept: ".json,application/json", multiple: false, reset: true })
const file = ref("")
const failure = ref("")
const busy = ref(false)
const report = shallowRef<McpReport>()
watch(server, () => {
  file.value = ""
  failure.value = ""
  report.value = undefined
})

onChange(async files => {
  const selected = files?.[0]
  if (!selected) return
  file.value = selected.name
  failure.value = ""
  report.value = undefined
  busy.value = true
  try {
    report.value = await checkToolListFile(selected, server.value || undefined)
  } catch (error) {
    failure.value = error instanceof Error ? error.message : "Couldn’t check this file."
  } finally {
    busy.value = false
  }
})
</script>

<template>
  <div class="flex flex-col gap-3 text-sm wrap-anywhere">
    <p class="text-muted">
      Check a saved <code>tools/list</code> response against what each MCP client does with it, using
      <a href="https://ismcpok.dev/docs" target="_blank" rel="noreferrer" class="inline-flex items-baseline gap-1 text-default underline">
        <img :src="mcpLogo" alt="" width="16" height="16" class="self-center">is-mcp-ok</a>.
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
    <McpClient v-else-if="report" :report :server style="--page-background: var(--canvas)" />
  </div>
</template>
