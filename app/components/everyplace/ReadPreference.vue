<script setup lang="ts">
import { readPreference, readPreferenceComputer, readPreferenceName, type ConnectionInventoryApp } from "~/utils/connection-migration"
import type { Item, WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: WorkspaceDetail; inventory: ConnectionInventoryApp[] }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()
const open = ref(false)
const busy = ref(false)
const failure = ref("")

const verified = computed(() => props.inventory.filter(app => app.status === "direct"))
const existing = computed(() => props.workspace.items.find(item => item.kind === "instruction" && item.name === readPreferenceName))
// An update keeps the computer the preference was created for; a new one waits for a choice.
const chosen = ref("")
const kept = computed(() => existing.value && readPreferenceComputer(existing.value.body))
const machineId = computed(() => existing.value ? kept.value : chosen.value)
const machine = computed(() => props.workspace.machines.find(m => m.id === machineId.value))
const body = computed(() => machine.value && readPreference(props.inventory, props.workspace.importProfile, machine.value.id))

async function save() {
  if (!body.value || !machine.value) return
  busy.value = true
  failure.value = ""
  const target = existing.value
  try {
    await $fetch<Item>(`/api/workspaces/${props.workspace.id}/items`, {
      method: "POST",
      body: {
        kind: "instruction", name: readPreferenceName, body: body.value, profile: props.workspace.importProfile,
        ...(target ? { id: target.id, version: target.version } : { machineId: machine.value.id }),
      },
    })
    toast.add({ title: target ? "Read preference updated" : "Read preference added", description: `Agents on ${machine.value.name} get it on their next sync.` })
    open.value = false
  } catch (error: unknown) {
    failure.value = (error as { statusCode?: number }).statusCode === 409
      ? "This workspace or instruction changed. Close this and try again."
      : "Couldn’t save the read preference. Try again in a moment."
  } finally {
    busy.value = false
    emit("refresh")
  }
}
</script>

<template>
  <UiButton v-if="verified.length" variant="outline" icon="i-lucide-route" label="Prefer verified reads" @click="open = true; failure = ''" />
  <UiModal
    v-model:open="open"
    title="Prefer verified reads through Everyplace"
    description="Agents on one computer read these apps through Everyplace before Executor. Writes and other apps stay on Executor."
  >
    <template #body>
      <div class="flex flex-col gap-4 text-sm">
        <p>Verified apps · <strong>{{ verified.map(app => app.name).join(", ") }}</strong></p>
        <p class="text-muted">Import profile · <strong class="text-default">{{ workspace.importProfile }}</strong></p>
        <template v-if="existing">
          <p v-if="machine">Computer · <strong>{{ machine.name }}</strong>. Updating refreshes the app list and keeps the computers it is turned on for.</p>
          <p v-else role="alert" class="text-warning">
            {{ kept ? "The computer this preference names is no longer paired." : "This preference was edited by hand." }}
            Remove {{ readPreferenceName }} in Instructions, then add it again.
          </p>
        </template>
        <p v-else-if="!workspace.machines.length" class="text-muted">Pair the computer you want this on first.</p>
        <div v-else class="flex flex-col gap-1.5">
          <label for="read-preference-computer" class="font-medium">Computer</label>
          <select id="read-preference-computer" v-model="chosen" data-slot="select-trigger" class="cursor-pointer pointer-coarse:min-h-11 pointer-coarse:text-base">
            <option value="" disabled>Choose a computer</option>
            <option v-for="m in workspace.machines" :key="m.id" :value="m.id">{{ m.name }}</option>
          </select>
          <p class="text-xs text-muted">Every other computer gets this instruction turned off. Change that later in Instructions.</p>
        </div>
        <template v-if="body">
          <p class="text-muted">Agents stop and report instead of falling back when Everyplace denies a read, uses another account or profile, or cannot tell which. A fallback to Executor names its reason.</p>
          <pre class="max-h-60 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">{{ body }}</pre>
        </template>
      </div>
    </template>
    <template #footer>
      <div class="flex w-full flex-wrap justify-end gap-2">
        <p v-if="failure" role="alert" class="w-full text-sm text-error">{{ failure }}</p>
        <UiButton variant="ghost" label="Cancel" @click="open = false" />
        <UiButton :label="existing ? 'Update preference' : 'Add preference'" :disabled="!body" :loading="busy" @click="save" />
      </div>
    </template>
  </UiModal>
</template>
