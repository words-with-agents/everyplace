<script setup lang="ts">
import AgentAccessSelect from "./AgentAccessSelect.vue"
import type { WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: { id: string; name: string; logo: string | null }; agentAccess?: WorkspaceDetail["agentAccess"]; shareSessions?: boolean; agentMemory?: boolean; refresh: () => Promise<void> }>()
const emit = defineEmits<{ saved: []; close: [] }>()
const name = ref(props.workspace.name)
const logo = ref(props.workspace.logo)
const { choose, busy, error } = useImageUpload(image => { logo.value = image })
const toast = useToast()
// The switch being saved. It shows its new state at once, until the profile is read again.
const saving = ref<{ path: string; enabled: boolean }>()
const shown = (path: string, saved: boolean) => saving.value?.path === path ? saving.value.enabled : saved

async function change(path: string, setting: string, enabled: boolean) {
  saving.value = { path, enabled }
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/${path}`, { method: "POST", body: { enabled } })
  } catch (e) {
    toast.add({ title: `Couldn't change ${setting}`, description: problemText(e), color: "error" })
  }
  // After a failure too: the change can be saved even when its answer is lost.
  await props.refresh()
  saving.value = undefined
}

async function save() {
  if (busy.value || !name.value.trim()) return
  busy.value = true
  try {
    const trimmed = name.value.trim()
    const body = logo.value === props.workspace.logo || Boolean(logo.value?.startsWith("/"))
      ? { name: trimmed }
      : { name: trimmed, logo: logo.value }
    await $fetch(`/api/workspaces/${props.workspace.id}`, {
      method: "PATCH", body,
    })
    emit("saved")
  } catch (e) {
    error.value = `Couldn't save changes. ${problemText(e)}`
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiModal :open="true" title="Library settings" description="Name, logo and agent access for your private library." hide-description @update:open="emit('close')">
    <template #body>
      <form id="edit-workspace" class="flex flex-col gap-2" @submit.prevent="save">
        <div class="mb-4 flex flex-wrap items-center gap-2">
          <UiAvatar :src="logo ?? undefined" :alt="name" size="lg" class="rounded-lg!" />
          <UiButton variant="outline" :label="logo ? 'Change logo' : 'Upload logo'" :disabled="busy" @click="choose()" />
          <UiButton v-if="logo" variant="ghost" label="Remove logo" :disabled="busy" @click="logo = null" />
        </div>
        <label for="workspace-name" class="text-sm font-medium">Name</label>
        <UiInput id="workspace-name" v-model="name" autofocus maxlength="60" required />
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
      </form>
      <section class="mt-6 flex flex-col gap-2 border-t border-default pt-4 text-sm">
        <AgentAccessSelect v-if="agentAccess !== undefined" description-id="workspace-access-help" :workspace-id="workspace.id" :access="agentAccess" @saved="refresh()" />
        <p v-else role="status" class="text-muted">The current Agent access level is unavailable.</p>
        <p id="workspace-access-help" class="text-xs text-muted">Read and publish includes changing the library logo and computer images. Access changes apply immediately to all authorized agents. Cancel only discards name and logo edits.</p>
      </section>
      <section v-if="shareSessions !== undefined" class="mt-4 flex items-center justify-between gap-3 border-t border-default pt-4 text-sm">
        <div class="flex flex-col items-start gap-1">
          <label for="session-sharing" class="font-medium">Session sharing</label>
          <p id="session-sharing-help" class="text-xs text-muted">Paired browsers read sessions live from your computers. Sessions are never uploaded. This applies to every computer on your account, on its next sync.</p>
        </div>
        <UiSwitch id="session-sharing" :model-value="shown('share-sessions', shareSessions)" aria-describedby="session-sharing-help" :read-only="!!saving" @update:model-value="change('share-sessions', 'session sharing', $event!)" />
      </section>
      <section v-if="agentMemory !== undefined" class="mt-4 flex items-center justify-between gap-3 border-t border-default pt-4 text-sm">
        <div class="flex flex-col items-start gap-1">
          <label for="agent-memory" class="font-medium">Agent memory</label>
          <p id="agent-memory-help" class="text-xs text-muted">Off stops Claude Code and Codex from using or saving memories. On keeps each computer’s own setting. Saved memories are kept. New sessions follow after the next sync. Computers set to Skills only or with an older CLI don’t change.</p>
        </div>
        <UiSwitch id="agent-memory" :model-value="shown('agent-memory', agentMemory)" aria-describedby="agent-memory-help" :read-only="!!saving" @update:model-value="change('agent-memory', 'agent memory', $event!)" />
      </section>
    </template>
    <template #footer>
      <div class="flex justify-end gap-2">
        <UiButton variant="ghost" label="Cancel" @click="emit('close')" />
        <UiButton type="submit" form="edit-workspace" label="Save changes" :loading="busy" :disabled="!name.trim()" />
      </div>
    </template>
  </UiModal>
</template>
