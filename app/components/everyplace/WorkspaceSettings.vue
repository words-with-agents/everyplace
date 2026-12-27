<script setup lang="ts">
import AgentAccessSelect from "./AgentAccessSelect.vue"
import type { WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspace: { id: string; name: string; logo: string | null }; agentAccess?: WorkspaceDetail["agentAccess"]; shareSessions?: boolean }>()
const emit = defineEmits<{ saved: []; close: []; access: [] }>()
const name = ref(props.workspace.name)
const logo = ref(props.workspace.logo)
const { choose, busy, error } = useImageUpload(image => { logo.value = image })
const toast = useToast()
const savingSessions = ref(false)

async function toggleSessions() {
  savingSessions.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/share-sessions`, { method: "POST", body: { enabled: !props.shareSessions } })
    emit("access")
  } catch {
    toast.add({ title: "Couldn't change session sharing. Try again.", color: "error" })
  } finally {
    savingSessions.value = false
  }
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
    error.value = (e as { statusCode?: number }).statusCode === 409
      ? "You already have a profile with that name." : "Couldn't save changes. Try again."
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
        <AgentAccessSelect v-if="agentAccess !== undefined" description-id="workspace-access-help" :workspace-id="workspace.id" :access="agentAccess" @saved="emit('access')" />
        <p v-else role="status" class="text-muted">The current Agent access level is unavailable.</p>
        <p id="workspace-access-help" class="text-xs text-muted">Read and publish includes changing the library logo and computer images. Access changes apply immediately to all authorized agents. Cancel only discards name and logo edits.</p>
      </section>
      <section v-if="shareSessions !== undefined" class="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-default pt-4 text-sm">
        <div class="space-y-1">
          <h3 class="font-medium">Session sharing {{ shareSessions ? "on" : "off" }}</h3>
          <p class="text-xs text-muted">Paired browsers read sessions live from your computers. Sessions are never uploaded. This applies to every computer on your account, on its next sync.</p>
        </div>
        <UiButton variant="outline" :label="shareSessions ? 'Turn off' : 'Turn on'" :loading="savingSessions" :disabled="savingSessions" @click="toggleSessions" />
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
