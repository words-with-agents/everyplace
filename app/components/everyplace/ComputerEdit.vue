<script setup lang="ts">
import { computerIcons, isComputerIconUrl, type ComputerIcon } from "../../../shared/computer-activity"
import type { Machine, WorkspaceDetail } from "../../../shared/workspace"
import ComputerDevice from "./ComputerDevice.vue"

const props = defineProps<{ workspace: WorkspaceDetail; machine: Machine }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const toast = useToast()
const name = ref(props.machine.name)
const icon = ref<ComputerIcon>(props.machine.icon ?? "ridge")
const labels = {
  ridge: "Sunrise", server: "Server", tide: "Coast", dusk: "Twilight",
  forest: "Forest", desktop: "Desktop", mini: "Mini", tower: "Tower",
}
const { choose, busy, error } = useImageUpload(image => { icon.value = image })
const saving = ref(false)
async function save() {
  if (!name.value.trim() || saving.value || busy.value) return
  saving.value = true
  try {
    const currentIcon = icon.value
    const body = isComputerIconUrl(currentIcon)
      ? { name: name.value.trim() }
      : { name: name.value.trim(), icon: currentIcon }
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, {
      method: "PATCH", body,
    })
    emit("refresh")
    emit("close")
    toast.add({ title: "Computer updated" })
  } catch {
    toast.add({ title: "Couldn't update the computer", description: "Try again in a moment.", color: "error" })
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <UiModal :open="true" title="Edit computer" :description="`Only in ${workspace.name}. The computer keeps its system name.`" @update:open="emit('close')">
    <template #body>
      <form id="edit-computer" class="flex flex-col gap-2 text-sm" @submit.prevent="save">
        <label for="computer-name" class="font-medium">Display name</label>
        <UiInput id="computer-name" v-model="name" autofocus required maxlength="80" autocomplete="off" @focus="($event.target as HTMLInputElement).select()" />
        <fieldset class="mt-4 grid grid-cols-4 gap-2">
          <legend class="mb-2 font-medium">Icon</legend>
          <button
            v-for="choice in computerIcons" :key="choice" type="button" class="rounded-lg p-2 hover:bg-muted aria-pressed:bg-elevated aria-pressed:ring-2 aria-pressed:ring-inverted"
            :aria-label="labels[choice]" :title="labels[choice]" :aria-pressed="icon === choice" @click="icon = choice"
          >
            <ComputerDevice :icon="choice" class="w-full" />
          </button>
        </fieldset>
        <div class="flex items-center gap-3">
          <ComputerDevice v-if="icon.startsWith('data:') || icon.startsWith('/')" :icon="icon" class="w-16" />
          <UiButton label="Upload computer image" variant="outline" :loading="busy" @click="choose()" />
        </div>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
      </form>
    </template>
    <template #footer>
      <div class="flex justify-end gap-2">
        <UiButton variant="ghost" label="Cancel" @click="emit('close')" />
        <UiButton type="submit" form="edit-computer" label="Save changes" :disabled="busy || !name.trim()" :loading="saving" />
      </div>
    </template>
  </UiModal>
</template>
