<script setup lang="ts">
import { useFileDialog } from "@vueuse/core"
import CopyPrompt from "./CopyPrompt.vue"
import { executorImport, ImportProfileError, importSource, importStatus } from "~/utils/executor-import"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail }>()
const emit = defineEmits<{ refresh: [] }>()
const open = ref(false)
const { open: choose, onChange } = useFileDialog({ accept: ".json,application/json", multiple: false, reset: true })
const failure = ref("")
const busy = ref(false)
const entries = ref<ReturnType<typeof executorImport>>([])
const profile = computed(() => {
  const first = entries.value[0]
  return first && "profile" in first ? first.profile : undefined
})
const selected = ref<boolean[]>([])
const added = ref<Item[]>([])
const source = "file:loadout-executor.json"
const imported = computed(() => props.workspace.items.filter(item => item.kind === "connection" && item.source === source))
const viaExecutor = computed(() => imported.value.filter(item => item.body.startsWith("https://mcp.executor.sh/")).length)
const rows = computed(() => {
  const items = [...props.workspace.items, ...added.value]
  return entries.value.map((row, index) => ({ ...row, index, status: importStatus(row, items) }))
})
const saved = computed(() => rows.value.filter(row => row.status === "Saved").length)
const batch = computed(() => rows.value.filter(row => row.status === "Available" && selected.value[row.index]))

function close() {
  if (busy.value) return
  open.value = false
  reset()
}

function reset() {
  failure.value = ""
  selected.value = []
  entries.value = []
  added.value = []
}

onChange(async files => {
  const file = files?.[0]
  if (!file) return
  reset()
  if (file.size > 1024 ** 2) {
    failure.value = "Choose a file under 1 MB. Ask your agent to split a larger import."
    return
  }
  busy.value = true
  try {
    entries.value = executorImport(JSON.parse(await file.text()), props.workspace.name)
  } catch (error) {
    failure.value = error instanceof ImportProfileError
      ? error.message
      : "Check the file with your agent. Use the JSON format in the prompt, with unique names and no extra fields."
  } finally {
    busy.value = false
  }
})

async function save() {
  busy.value = true
  failure.value = ""
  for (const row of batch.value) {
    const { kind, name, body, index } = row
    try {
      const item = await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
        method: "POST",
        body: { kind, name, body, profile: profile.value, source: ("localFiles" in row ? importSource(row) : undefined) ?? source },
      })
      added.value.push(item)
      selected.value[index] = false
    } catch {
      failure.value = `Couldn’t save ${name}. Review the remaining selection and try again.`
      break
    }
  }
  emit("refresh")
  busy.value = false
}
</script>

<template>
  <UiButton variant="outline" icon="i-lucide-import" label="Import from Executor" @click="open = true" />
  <UiModal
    :open="open"
    @update:open="close"
    title="Import from Executor"
    :description="`Choose what to sync to every computer in ${workspace.name}. Your Executor setup stays connected.`"
  >
    <template #body>
      <div class="space-y-4 text-sm">
        <template v-if="!rows.length">
          <p v-if="imported.length" class="rounded-md bg-muted p-3">
            Imported servers · {{ imported.length - viaExecutor }} direct · {{ viaExecutor }} via Executor
            <span class="mt-1 block text-muted">Choose the same file to resume, or run the prompt again to check for new direct servers.</span>
          </p>
          <div class="space-y-2">
            <h3 class="font-medium">1. Ask your agent to prepare the import</h3>
            <p class="text-muted">Paste the prompt into an agent with Executor access. It can check recent use with your permission and suggest changes to your skills.</p>
            <CopyPrompt action="migrate-from-executor" />
          </div>
          <div class="space-y-2 border-t border-default pt-4">
            <h3 class="font-medium">2. Review the file here</h3>
            <p class="text-muted">Choose loadout-executor.json. The file stays in this browser. Only the items you select will sync.</p>
          </div>
        </template>
        <template v-else>
          <p role="status" class="font-medium tabular-nums">{{ saved }} of {{ rows.length }} saved</p>
          <p v-if="profile" class="text-muted">Destination workspace · <strong>{{ profile }}</strong></p>
          <p v-else class="text-muted">Loadout cannot verify the permissions in this file. Check access in Executor and remove any secrets before importing. A direct server may grant different permissions.</p>
          <p v-if="rows.some(row => row.status === 'Name in use')" class="text-muted">
            A name in use has different content in Loadout. To keep both, change the name in the file and choose it again.
          </p>
          <ul class="divide-y divide-default">
            <li v-for="row in rows" :key="row.index" class="py-3 wrap-anywhere">
              <label class="flex items-start gap-3">
                <UiCheckbox v-model="selected[row.index]" class="mt-1" :disabled="busy || row.status !== 'Available'" />
                <span class="min-w-0 flex-1">
                  <span class="font-medium">{{ row.name }}</span>
                  <span v-if="row.recent" class="ml-2 text-xs text-muted">Used in the last 30 days</span>
                  <span class="block text-xs text-muted">{{ row.detail }}</span>
                </span>
                <span v-if="row.status !== 'Available'" class="text-xs text-muted">{{ row.status }}</span>
              </label>
              <p v-if="row.kind === 'connection'" class="mt-1 pl-7 font-mono text-xs text-muted">{{ row.body }}</p>
              <pre v-else class="mt-2 max-h-40 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ row.body }}</pre>
            </li>
          </ul>
          <p v-if="saved" class="text-muted">For saved servers, copy the configuration from Connections, sign in and test a familiar task with your agent.</p>
        </template>
        <p v-if="failure && !rows.length" role="alert" class="text-error">{{ failure }}</p>
        <UiButton variant="outline" icon="i-lucide-file-up" :disabled="busy" :label="rows.length ? 'Choose another file' : 'Choose file'" @click="choose()" />
      </div>
    </template>
    <template v-if="rows.length" #footer>
      <div class="flex w-full flex-wrap justify-end gap-2">
        <p v-if="failure" role="alert" class="w-full text-sm text-error">{{ failure }}</p>
        <UiButton variant="ghost" :disabled="busy" :label="saved ? 'Done' : 'Cancel'" @click="close" />
        <UiButton
          v-if="batch.length"
          :loading="busy"
          :label="batch.length === 1 ? 'Import 1 item' : `Import ${batch.length} items`"
          @click="save"
        />
      </div>
    </template>
  </UiModal>
</template>
