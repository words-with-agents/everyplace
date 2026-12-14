<script setup lang="ts">
import { useFileDialog } from "@vueuse/core"

import AgentAccessSelect from "./AgentAccessSelect.vue"
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspace: { id: string; name: string; logo: string | null }; agentAccess?: WorkspaceDetail["agentAccess"] }>()
const emit = defineEmits<{ saved: []; close: []; access: [] }>()
const name = ref(props.workspace.name)
const logo = ref(props.workspace.logo)
const busy = ref(false)
const error = ref("")
const { open: choose, onChange } = useFileDialog({ accept: "image/png,image/jpeg,image/webp,image/svg+xml", multiple: false, reset: true })

onChange(async files => {
  const file = files?.[0]
  if (!file) return
  const image = new Image()
  image.src = URL.createObjectURL(file)
  busy.value = true
  error.value = ""
  try {
    await image.decode()
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 96
    const scale = 96 / Math.max(image.naturalWidth, image.naturalHeight)
    const w = image.naturalWidth * scale
    const h = image.naturalHeight * scale
    canvas.getContext("2d")!.drawImage(image, (96 - w) / 2, (96 - h) / 2, w, h)
    logo.value = canvas.toDataURL()
  } catch {
    error.value = "Choose a PNG, JPEG, WebP or SVG image."
  } finally {
    URL.revokeObjectURL(image.src)
    busy.value = false
  }
})

async function save() {
  if (busy.value || !name.value.trim()) return
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}`, {
      method: "PATCH", body: { name: name.value.trim(), logo: logo.value },
    })
    emit("saved")
  } catch (e) {
    error.value = (e as { statusCode?: number }).statusCode === 409
      ? "You already have a workspace with that name." : "Couldn't save changes. Try again."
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
          <UiAvatar :src="logo ?? undefined" :alt="name" size="lg" class="rounded-lg" />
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
        <p id="workspace-access-help" class="text-xs text-muted">Access changes apply immediately to all authorized agents. Cancel only discards name and logo edits.</p>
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
