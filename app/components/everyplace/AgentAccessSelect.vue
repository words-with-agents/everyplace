<script setup lang="ts">
import type { WorkspaceDetail } from "../Workspace.vue"

const props = defineProps<{ workspaceId: string; access: WorkspaceDetail["agentAccess"] }>()
const emit = defineEmits<{ saved: [] }>()
const toast = useToast()
const busy = ref(false)

async function change(event: Event) {
  const select = event.target as HTMLSelectElement
  busy.value = true
  try {
    await $fetch(`/api/workspaces/${props.workspaceId}/access`, { method: "POST", body: { access: select.value as typeof props.access } })
    emit("saved")
    toast.add({ title: "Agent access saved" })
  } catch {
    select.value = props.access
    toast.add({ title: "Couldn't change access. Try again.", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <label class="flex flex-wrap items-center justify-between gap-2 font-medium">
    Agent access
    <select class="rounded-lg border border-default bg-default px-2 py-1.5" :value="access" :disabled="busy" @change="change">
      <option value="off">Off</option>
      <option value="read">Read only</option>
      <option value="publish">Read and publish</option>
    </select>
  </label>
</template>
