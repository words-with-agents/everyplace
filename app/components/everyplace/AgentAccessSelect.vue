<script setup lang="ts">
import { accessLevels, type Access } from "~/utils/consent-access"
import type { WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ workspaceId: string; access: WorkspaceDetail["agentAccess"]; descriptionId?: string }>()
const emit = defineEmits<{ saved: [] }>()
const toast = useToast()
const busy = ref(false)

async function change(event: Event) {
  const select = event.target as HTMLSelectElement
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspaceId}/access`, { method: "POST", body: { access: select.value as Access } })
    emit("saved")
    toast.add({ title: "Agent access saved" })
  } catch (error) {
    select.value = props.access
    toast.add({ title: "Couldn't change access", description: problemText(error), color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <label class="flex flex-wrap items-center justify-between gap-2 font-medium">
    Agent access
    <select class="rounded-lg border border-default bg-default px-2 py-1.5" :aria-describedby="descriptionId" :value="access" :disabled="busy" @change="change">
      <option v-for="level in accessLevels" :key="level.value" :value="level.value">{{ level.label }}</option>
    </select>
  </label>
</template>
