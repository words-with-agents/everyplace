<script setup lang="ts">
import type { Machine, WorkspaceDetail } from "../../../shared/workspace"

const props = defineProps<{ machine: Machine; workspace: WorkspaceDetail; refresh: () => Promise<void> }>()
const toast = useToast()
const busy = ref(false)
const preference = ref<string>(props.machine.cua?.preference ?? "disabled")
const instructions = ref(props.machine.cua?.instructions ?? "")
const choices = [
  { label: "Disabled", icon: "i-lucide-ban", value: "disabled" },
  { label: "Available", icon: "i-lucide-monitor", value: "available" },
  { label: "Preferred", icon: "i-lucide-star", value: "preferred" },
]

async function save() {
  busy.value = true
  const cua: Machine["cua"] = preference.value === "disabled" ? null : {
    preference: preference.value === "preferred" ? "preferred" : "available", instructions: instructions.value.trim(),
  }
  try {
    await $fetch(`/api/workspaces/${props.workspace.id}/machines/${props.machine.id}`, { method: "PATCH", body: { cua } })
    await props.refresh()
    toast.add({ title: "Computer use saved" })
  } catch {
    toast.add({ title: "Couldn't save computer use", color: "error" })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <form class="space-y-4 border-b border-default py-5" @submit.prevent="save">
    <div>
      <h2 class="text-base font-semibold">Computer use</h2>
      <p class="mt-1.5 text-muted">Tell agents in {{ workspace.name }} which computers to use first. This preference grants no access and installs no software.</p>
    </div>
    <UiTabs v-model="preference" :items="choices" label="Computer use" :disabled="busy" />
    <UiFormField v-if="preference !== 'disabled'" label="Instructions for agents (optional)" description="Visible to agents on this profile. Leave out passwords and private details.">
      <UiTextarea v-model="instructions" class="w-full" :rows="3" maxlength="1000" placeholder="For signed-in sites, use the remote-browser skill. Open a new tab and close it when done." />
    </UiFormField>
    <UiButton v-if="machine.cua || preference !== 'disabled'" type="submit" :loading="busy" label="Save computer use" />
  </form>
</template>
