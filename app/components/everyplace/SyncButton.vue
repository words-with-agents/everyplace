<script setup lang="ts">
const props = defineProps<{ workspaceId: string; label?: string }>()
const emit = defineEmits<{ refresh: [] }>()
const toast = useToast()
const busy = ref(false)
async function sync() {
  busy.value = true
  try {
    const { revision } = await $fetch(`/api/workspaces/${props.workspaceId}/sync`, { method: "POST" })
    toast.add({ title: `Sync requested for revision ${revision}`, description: "Watchers check every 30 seconds by default. Offline computers catch up when they reconnect." })
    emit("refresh")
  } catch (error) {
    toast.add({ title: "Couldn't request sync", description: problemText(error), color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <UiButton variant="outline" class="rounded-full" icon="i-lucide-refresh-cw" :label="label ?? 'Sync computers'" :loading="busy" @click="sync" />
</template>
